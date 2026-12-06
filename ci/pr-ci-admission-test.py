"""Exercise the workflow's actual admission logic with synthetic Actions records."""
import json
import os
import re
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory
from textwrap import dedent
from types import SimpleNamespace
from unittest import TestCase, main
from unittest.mock import patch

yaml = Path(".github/workflows/pr-ci-admission.yml").read_text()
scope = {"__name__": "admission_fixture"}
exec(dedent(yaml.split("<<'PYTHON'\n")[1].rsplit("          PYTHON", 1)[0]), scope)
gates = Path(".github/workflows/pr-gates.yml").read_text()
scan_scope = {"__name__": "source_scan_fixture"}
exec(dedent(gates.split("<<'VERIFY_SOURCE'\n")[1].split("          VERIFY_SOURCE", 1)[0]), scan_scope)
source_scan = scan_scope["source_scan"]


class AdmissionConcurrencyTest(TestCase):
    def setUp(self):
        match = re.search(
            r"(?m)^jobs:\n  evidence:\n(?:(?!  \S).*\n)*?^    concurrency:\n((?:      .+\n)+)", yaml
        )
        self.assertIsNotNone(match, "jobs.evidence must define concurrency")
        self.concurrency = match[1]

    def test_evidence_lanes_are_shared_by_both_workflows(self):
        for caller in ("ci", "e2e"):
            caller_yaml = Path(f".github/workflows/{caller}.yml").read_text()
            self.assertRegex(caller_yaml, r"(?m)^    uses: \./\.github/workflows/pr-ci-admission\.yml$")

        match = re.search(r"(?m)^      group: >-\n((?:        .+\n)+)", self.concurrency)
        self.assertIsNotNone(match, "Expected a folded group expression with a lane suffix")
        group = " ".join(match[1].split())
        self.assertNotIn("%", group)

        # Parse the PR-number routing. The key must be independent of the caller.
        digit_check = r"endsWith\(format\('\{0\}', github\.event\.pull_request\.number \|\| 0\), '[0-9]'\)"
        clause = rf"(?:\({digit_check} \|\| {digit_check}\)|{digit_check}) && '(?P<lane>[0-6])' \|\| "
        match = re.fullmatch(
            rf"pr-ci-admission-\$\{{\{{ (?P<clauses>(?:{clause}){{7}})'(?P<fallback>7)' \}}\}}",
            group,
        )
        self.assertIsNotNone(match, "Expected one shared prefix and eight bounded lanes")
        fallback = match["fallback"]
        routes = {}
        for branch in re.finditer(clause, match["clauses"]):
            for digit in re.findall(r", '([0-9])'\)", branch[0]):
                self.assertNotIn(digit, routes, "A digit may appear in only one lane clause")
                routes[digit] = branch["lane"]

        for first_pr in (10, 3000):
            for offset, lane in enumerate("0123456701"):
                number = first_pr + offset
                with self.subTest(number=number):
                    self.assertEqual(routes.get(str(number)[-1], fallback), lane)
        self.assertEqual(routes.get("0", fallback), "0", "Missing PR numbers use lane 0")

    def test_evidence_queue_preserves_waiting_jobs(self):
        self.assertRegex(self.concurrency, r"(?m)^      cancel-in-progress: false$")
        self.assertRegex(self.concurrency, r"(?m)^      queue: max$")


class AdmissionTest(TestCase):
    def test_queued_admission_allows_main_to_advance(self):
        head = {"sha": "a" * 40, "ref": "topic", "repo": {"id": 1}}
        event = {"number": 4, "head": head, "base": {"sha": "b" * 40, "ref": "main", "repo": {"id": 2}},
                 "state": "open", "draft": False}
        live = deepcopy(event)
        live["base"]["sha"] = "c" * 40

        self.assertEqual(scope["current_identity"](live), scope["current_identity"](event))
        self.assertNotEqual(live["base"]["sha"], event["base"]["sha"])
        scope["verify_current"](lambda path: live, event)

    def test_current_binding_rejects_mismatched_head_or_base_identity(self):
        head = {"sha": "a" * 40, "ref": "topic", "repo": {"id": 1}}
        event = {"number": 4, "head": head, "base": {"sha": "b" * 40, "ref": "main", "repo": {"id": 2}},
                 "state": "open", "draft": False}

        for field, value in (("head", {**head, "sha": "c" * 40}),
                             ("base", {**event["base"], "ref": "release"}),
                             ("base", {**event["base"], "repo": {"id": 3}})):
            with self.subTest(field=field, value=value):
                candidate = deepcopy(event)
                candidate[field] = value
                self.assertNotEqual(scope["current_identity"](candidate), scope["current_identity"](event))
                with self.assertRaisesRegex(ValueError, "head, base, or readiness changed"):
                    scope["verify_current"](lambda path, candidate=candidate: candidate, event)

    def actions_fixture(self):
        head = {"sha": "a" * 40, "ref": "topic", "repo": {"id": 1}}
        pr = {"number": 4, "head": head, "base": {"sha": "b" * 40, "ref": "main", "repo": {"id": 2}},
              "created_at": "2026-01-01T00:00:00Z"}
        runs, jobs = [], {}

        def add(workflow, *names):
            run = len(runs) + 1
            timestamp = f"2026-01-01T00:00:{run:02d}Z"
            runs.append(dict(id=run, run_number=run, run_attempt=1, status="completed",
                             conclusion="success", event="pull_request", pull_requests=[deepcopy(pr)],
                             created_at=timestamp, updated_at=timestamp,
                             path=f".github/workflows/{workflow}.yml", head_sha=head["sha"],
                             head_branch=head["ref"], head_repository=head["repo"]))
            jobs[run] = [dict(id=run * 10 + i, name=name, status="completed", conclusion="success",
                              head_sha=head["sha"], run_id=run, run_attempt=1, html_url="synthetic",
                              started_at=timestamp)
                         for i, name in enumerate(names)]
            return jobs[run]

        def api(path):
            if path.startswith("actions/workflows/"):
                matches = [run for run in runs if Path(run["path"]).name == path.split("/")[2]]
                return {"total_count": len(matches), "workflow_runs": matches}
            rows = jobs[int(path.split("/")[2])]
            return {"total_count": len(rows), "jobs": rows}

        return pr, runs, add, api

    def wait_clock(self):
        clock = SimpleNamespace(now=0)
        clock.monotonic = lambda: clock.now

        def advance(seconds):
            clock.now += seconds

        clock.sleep = advance
        return clock

    def test_late_success_uses_one_wait_per_head(self):
        # Seconds after the first admission runner started on each recorded PR.
        for number, gates_ready, size_refresh, size_ready, historical_runner_seconds in (
            (3309, 487, None, 55, 949),
            (3320, 534, 430, 883, 950),
            (3332, 1092, None, 56, None),
        ):
            with self.subTest(pr=number):
                clock = self.wait_clock()
                pr, runs, add, api = self.actions_fixture()
                live = dict(pr, state="open", draft=False)
                add("pr-gates", "pr-lint", "gitleaks")
                add("pr-size", "pr-size-gate / gate")
                available = {1: 0, 2: 0}
                finished = {1: gates_ready, 2: size_ready}
                if size_refresh is not None:
                    add("pr-size", "pr-size-gate / gate")
                    runs[2]["event"] = "pull_request_review"
                    available[3] = size_refresh
                    finished.update({2: 7, 3: size_ready})

                def read(path):
                    if path.startswith("pulls/"):
                        return live
                    if path.startswith("actions/workflows/"):
                        result = api(path)
                        rows = []
                        for run in result["workflow_runs"]:
                            run_id = run["id"]
                            if clock.now >= available[run_id]:
                                rows.append(run if clock.now >= finished[run_id] else
                                            dict(run, status="in_progress", conclusion=None))
                        return {"workflow_runs": rows, "total_count": len(rows)}
                    run_id = int(path.split("/")[2])
                    if clock.now < finished[run_id]:
                        return {"jobs": [], "total_count": 0}
                    return api(path)

                with patch.dict(scope, time=clock):
                    first = scope["wait_for_evidence"](read, pr)
                    first_elapsed = clock.now
                    self.assertGreater(first_elapsed, 420)
                    self.assertEqual(scope["wait_for_evidence"](read, pr), first)
                    self.assertEqual(clock.now, first_elapsed, "The queued caller reads its own proof without polling")
                    if historical_runner_seconds is not None:
                        self.assertLess(clock.now, historical_runner_seconds)
                    self.assertEqual(first["pr-size-gate / gate"][0], 3 if size_refresh is not None else 2)

    def test_wait_refuses_cancelled_or_stale_evidence_and_respects_deadline(self):
        for stale in (False, True):
            with self.subTest(stale=stale):
                clock = self.wait_clock()
                pr, runs, add, api = self.actions_fixture()
                live = dict(pr, state="open", draft=False)
                add("pr-gates", "pr-lint", "gitleaks")
                add("pr-size", "pr-size-gate / gate")
                add("pr-gates", "pr-lint", "gitleaks")
                runs[2]["conclusion"] = "cancelled"

                def read(path):
                    if path.startswith("pulls/"):
                        if stale and clock.now >= 450:
                            return dict(live, head=dict(pr["head"], sha="d" * 40))
                        return live
                    return api(path)

                expected = "head, base, or readiness changed" if stale else "Timed out waiting"
                with patch.dict(scope, time=clock), self.assertRaisesRegex(ValueError, expected):
                    scope["wait_for_evidence"](read, pr)
                self.assertEqual(clock.now, 450 if stale else 1440)

    def test_evidence_allows_main_to_advance_after_runs(self):
        pr, _, add, api = self.actions_fixture()
        add("pr-gates", "pr-lint", "gitleaks")
        add("pr-size", "pr-size-gate / gate")

        pr["base"]["sha"] = "c" * 40
        self.assertEqual(scope["evidence"](api, pr), {
            "pr-lint": (1, 1, 10),
            "gitleaks": (1, 1, 11),
            "pr-size-gate / gate": (2, 1, 20),
        })

    def test_skipped_reviews_never_supply_or_supersede_size_evidence(self):
        for event, conclusion in (("pull_request_review", "skipped"),
                                  ("pull_request_review", "success"), ("pull_request", "success")):
            with self.subTest(event=event, conclusion=conclusion):
                pr, runs, add, api = self.actions_fixture()
                add("pr-gates", "pr-lint", "gitleaks")
                measured = add("pr-size", "pr-size-gate / gate")[0]
                ignored = add("pr-size", "pr-size-gate")
                runs[-1].update(event=event, conclusion=conclusion)
                ignored[0]["conclusion"] = "skipped"
                self.assertEqual(scope["evidence"](api, pr)["pr-size-gate / gate"], (2, 1, 20))
                ignored.append(ignored[0] | dict(id=31, name="pr-size-gate / gate", conclusion="failure"))
                with self.assertRaisesRegex(ValueError, "concluded failure"):
                    scope["evidence"](api, pr)
                ignored.pop()
                measured["head_sha"] = runs[1]["head_sha"] = "d" * 40
                self.assertIsNone(scope["evidence"](api, pr))

    @staticmethod
    def edit_expression(closed, required, ignored):
        if not ignored.startswith("pr-gates"):
            required, ignored = ignored, required
        return f"{closed} && '{ignored}' || '{required}'"

    def test_literal_edit_names_match_the_workflow(self):
        # Both scripts recognize the unevaluated job-name expression; keep it identical to pr-gates.yml.
        self.assertEqual(scope["CLOSED_EDIT"], scan_scope["CLOSED_EDIT"])
        self.assertEqual(scope["IGNORED"], scan_scope["IGNORED_EDIT"])
        for required, ignored in scan_scope["IGNORED_EDIT"].items():
            literal = "$" + "{{ " + self.edit_expression(scan_scope["CLOSED_EDIT"], required, ignored) + " }}"
            self.assertEqual(gates.count(f"\n    name: {literal}\n"), 1)
            self.assertTrue(scan_scope["ignored_edit_name"](literal))
        self.assertFalse(scan_scope["ignored_edit_name"]("pr-lint"))

    def test_metadata_checks_use_the_latest_source_scan(self):
        pr, runs, add, api = self.actions_fixture()
        merge_sha = "c" * 40
        def steps(ref, number=4):
            return [{"name": name, "conclusion": "success"}
                    for name in ("Scan the full history", f"Scan PR {number} on 2:{ref} at {merge_sha}")]

        source = add("pr-gates", "pr-lint", "gitleaks")[1]
        source["steps"] = steps("main")
        runs[0]["pull_requests"] = []  # GitHub omits associations for some fork runs.
        lint, skipped, routing = add("pr-gates", "pr-lint", "gitleaks", "release-runner / provenance")
        lint["labels"] = ["ubuntu-24.04"]
        skipped.update(labels=[], conclusion="skipped", runner_id=None, steps=[])
        routing.update(labels=["ubuntu-latest"], conclusion="skipped", runner_id=None, steps=[])
        runs[-1]["conclusion"] = "cancelled"
        current = add("pr-gates", "pr-lint", "gitleaks")[0]["run_id"]
        pr["base"]["sha"] = "c" * 40
        def lookup(retarget="", sha=merge_sha):
            return source_scan(api, pr, current, retarget, sha)

        self.assertEqual(lookup(), (runs[0]["created_at"], 11, "synthetic"))
        with patch.dict(routing, conclusion="success"):
            with self.assertRaisesRegex(ValueError, "latest source run did not finish"):
                lookup()
        def cancelled_without_jobs(path):
            return {"total_count": 0, "jobs": []} if path.startswith("actions/runs/2/") else api(path)

        self.assertEqual(source_scan(cancelled_without_jobs, pr, current, "", merge_sha), lookup())
        with patch.dict(runs[1], run_attempt=2):
            with self.assertRaisesRegex(ValueError, "latest source run did not finish"):
                source_scan(cancelled_without_jobs, pr, current, "", merge_sha)
        self.assertIsNone(lookup(sha="d" * 40))
        with patch.dict(runs[0], conclusion="cancelled"):
            self.assertIsNone(lookup(runs[1]["created_at"]))
        with patch.dict(source, steps=steps("main")[:1]):
            self.assertIsNone(lookup())

        newer = add("pr-gates", "pr-lint", "gitleaks")[1]
        for reason in ("failure", "skipped", "cancelled", "success"):
            with self.subTest(reason=reason), patch.dict(newer, conclusion=reason, steps=[]):
                with self.assertRaisesRegex(ValueError, "latest source scan did not pass"):
                    lookup()
        with patch.dict(runs[-1], status="queued", conclusion=None):
            self.assertIsNone(lookup())
        for invalid in ({"conclusion": "cancelled"}, {"run_attempt": 2}):
            with patch.dict(runs[-1], invalid), self.assertRaisesRegex(ValueError, "latest source run did not finish"):
                lookup()

        newer["steps"] = steps("main")
        with patch.dict(runs[0], run_attempt=2, updated_at=runs[-1]["created_at"]):
            with self.assertRaisesRegex(ValueError, "An older source run was retried"):
                lookup()
            later = "2026-01-01T00:00:10Z"
            with patch.dict(runs[-1], run_attempt=2), patch.dict(newer, run_attempt=2, started_at=later):
                self.assertEqual(lookup(), (later, 41, "synthetic"))

        pr["base"]["ref"] = "release"
        runs[-1]["pull_requests"] = [deepcopy(pr)]
        self.assertIsNone(lookup())
        retarget = add("pr-gates", "pr-lint", "gitleaks")[1]
        retarget["steps"] = steps("release")
        stamp = runs[-1]["created_at"]
        self.assertEqual(lookup(stamp), (stamp, 51, "synthetic"))
        with patch.dict(retarget, steps=retarget["steps"] + retarget["steps"][1:]):
            self.assertIsNone(lookup(stamp))
        self.assertIsNone(lookup(stamp, sha="d" * 40))
        sibling = add("pr-gates", "pr-lint", "gitleaks")[1]
        runs[-1]["pull_requests"] = []
        sibling["steps"] = steps("release", 5)
        self.assertEqual(lookup(stamp), (stamp, 51, "synthetic"))
        with patch.dict(sibling["steps"][1], name=f"Scan PR 04 on 2:release at {merge_sha}"):
            self.assertIsNone(lookup(stamp))
        # A closed-PR edit run skips both jobs under ignored names and is passed over.
        ignored = add("pr-gates", "pr-gates ignored edit (lint)", "pr-gates ignored edit (scan)")
        for job in ignored:
            job.update(conclusion="skipped", runner_id=None, steps=[])
        self.assertEqual(lookup(stamp), (stamp, 51, "synthetic"))
        with patch.dict(ignored[1], conclusion="failure", runner_id=7):
            with self.assertRaisesRegex(ValueError, "latest source run did not finish"):
                lookup(stamp)
        # GitHub can publish the unevaluated name expression for a job skipped before a runner.
        for wrap in (lambda e: e, lambda e: "$" + "{{ " + e + " }}"):
            literal = add("pr-gates", *(wrap(self.edit_expression(scan_scope["CLOSED_EDIT"], *pair))
                                       for pair in scan_scope["IGNORED_EDIT"].items()))
            for job in literal:
                job.update(conclusion="skipped", runner_id=None, steps=[])
            self.assertEqual(lookup(stamp), (stamp, 51, "synthetic"))
            with patch.dict(literal[1], name="pr-gates ignored edit (other)"):
                with self.assertRaisesRegex(ValueError, "latest source run did not finish"):
                    lookup(stamp)
        # A run cancelled before the scan got a runner can keep the literal gitleaks
        # name. It holds no verdict, like a cancelled job named gitleaks.
        for wrap in (lambda e: e, lambda e: "$" + "{{ " + e + " }}"):
            with self.subTest(literal_cancel=wrap("")):
                name = wrap(self.edit_expression(scan_scope["CLOSED_EDIT"], "gitleaks",
                                                 scan_scope["IGNORED_EDIT"]["gitleaks"]))
                lint, scan = add("pr-gates", "pr-lint", name)
                lint.update(labels=["ubuntu-latest"], conclusion="cancelled", runner_id=0, steps=[])
                scan.update(conclusion="cancelled", runner_id=None, steps=[])
                runs[-1]["conclusion"] = "cancelled"
                self.assertIsNone(lookup(stamp))
                with patch.dict(scan, runner_id=7, steps=[{"name": "Scan the full history", "conclusion": "failure"}]):
                    with self.assertRaisesRegex(ValueError, "latest source run did not finish"):
                        lookup(stamp)
                with patch.dict(scan, name="pr-gates ignored edit (scan)"):
                    with self.assertRaisesRegex(ValueError, "latest source run did not finish"):
                        lookup(stamp)
                # A metadata run (both jobs on the edit runner) holds no source verdict,
                # so the lookup reuses the older source scan instead of rescanning.
                with patch.dict(lint, labels=["ubuntu-24.04"]), patch.dict(scan, labels=["ubuntu-24.04"]):
                    self.assertEqual(lookup(stamp), (stamp, 51, "synthetic"))
                    with patch.dict(scan, runner_id=7):
                        with self.assertRaisesRegex(ValueError, "latest source run did not finish"):
                            lookup(stamp)
                runs.pop()

        live = dict(pr, state="open", merge_commit_sha=merge_sha)
        scan_scope["verify_current"](lambda _: live, pr)
        # A base advance only regenerates the merge revision; head and target still bind.
        live["merge_commit_sha"] = "d" * 40
        scan_scope["verify_current"](lambda _: live, pr)
        for moved in (dict(live, head=dict(pr["head"], sha="d" * 40)), dict(live, state="closed"),
                      dict(live, base=dict(pr["base"], ref="moved-target"))):
            with self.assertRaisesRegex(ValueError, "head or target changed"):
                scan_scope["verify_current"](lambda _, moved=moved: moved, pr)

        latest_retarget = scan_scope["latest_retarget"]
        self.assertEqual(latest_retarget(lambda _: [], 4), "")
        ignored_events = [{"event": "commented"}] * 100
        change = {"event": "base_ref_changed", "created_at": stamp}
        pages = lambda path: ignored_events if path.endswith("&page=1") else [change]
        self.assertEqual(latest_retarget(pages, 4), stamp)
        with self.assertRaisesRegex(ValueError, "Incomplete PR retarget history"):
            latest_retarget(lambda _: ignored_events, 4)

    def test_metadata_verifier_only_skips_scan_for_current_success(self):
        pr, runs, add, api = self.actions_fixture()
        jobs = add("pr-gates", "pr-lint", "gitleaks")
        source = jobs[1]
        merge_sha = "c" * 40
        live = dict(pr, state="open", merge_commit_sha=merge_sha)

        def gh(command, *, timeout):
            path = command[-1].removeprefix("repos/example/web/")
            if path == "pulls/4":
                result = live
            elif path.startswith("issues/4/timeline?"):
                result = []
            else:
                result = api(path)
            return json.dumps(result).encode()

        with TemporaryDirectory() as work:
            event, output = Path(work) / "event.json", Path(work) / "output"
            event.write_text(json.dumps({"pull_request": pr}))
            env = dict(GITHUB_EVENT_PATH=str(event), GITHUB_OUTPUT=str(output),
                       GITHUB_REPOSITORY="example/web", GITHUB_RUN_ID="2", GITHUB_SHA=merge_sha)
            with patch.dict(os.environ, env), patch("subprocess.check_output", side_effect=gh), patch("sys.argv", ["verifier"]):
                with patch.dict(runs[0], status="queued", conclusion=None):
                    scan_scope["main"]()
                self.assertFalse(output.exists(), "Pending source must select the full scan")

                cancelled = dict(source, id=12, run_attempt=2, conclusion="cancelled", runner_id=None, steps=[])
                jobs.append(cancelled)
                with patch.dict(runs[0], run_attempt=2, conclusion="cancelled"):
                    scan_scope["main"]()
                    self.assertFalse(output.exists(), "Cancellation before a runner starts must select the full scan")
                    with patch.dict(cancelled, runner_id=123):
                        with self.assertRaisesRegex(ValueError, "latest source run did not finish"):
                            scan_scope["main"]()
                    failed_scan = dict(name="Scan the full history", conclusion="failure")
                    with patch.dict(source, conclusion="failure", steps=[failed_scan]):
                        with self.assertRaisesRegex(ValueError, "latest source run did not finish"):
                            scan_scope["main"]()
                jobs.pop()

                source["steps"] = [dict(name="Scan the full history", conclusion="success")]
                scan_scope["main"]()
                self.assertFalse(output.exists(), "Missing revision receipt must select the full scan")

                receipt = dict(name=f"Scan PR 4 on 2:main at {merge_sha}", conclusion="success")
                source["steps"].append(receipt)
                with patch.dict(source, conclusion="failure"):
                    with self.assertRaisesRegex(ValueError, "latest source scan did not pass"):
                        scan_scope["main"]()
                self.assertFalse(output.exists())

                scan_scope["main"]()
                self.assertEqual(output.read_text(), "reused=true\n")

                with patch("sys.argv", ["verifier", "--current-only"]):
                    scan_scope["main"]()
                    with patch.dict(live, merge_commit_sha="d" * 40):
                        scan_scope["main"]()
                    with patch.dict(live, head=dict(pr["head"], sha="d" * 40)):
                        with self.assertRaisesRegex(ValueError, "head or target changed"):
                            scan_scope["main"]()
                self.assertEqual(output.read_text(), "reused=true\n")

    def test_evidence_rejects_mismatched_run_association(self):
        pr, runs, add, api = self.actions_fixture()
        add("pr-gates", "pr-lint", "gitleaks")
        add("pr-size", "pr-size-gate / gate")
        pr["base"]["sha"] = "c" * 40

        for run in runs:
            association = run["pull_requests"][0]
            for path, value in (
                (("number",), 5),
                (("head", "sha"), "d" * 40),
                (("head", "ref"), "other-topic"),
                (("head", "repo", "id"), 3),
                (("base", "ref"), "release"),
                (("base", "repo", "id"), 4),
            ):
                with self.subTest(workflow=run["path"], field=".".join(path)):
                    candidate = deepcopy(association)
                    field = candidate
                    for key in path[:-1]:
                        field = field[key]
                    field[path[-1]] = value
                    with patch.dict(run, pull_requests=[candidate]):
                        self.assertIsNone(scope["evidence"](api, pr))

    def test_current_jobs_and_refusals(self):
        pr, runs, add, api = self.actions_fixture()
        evidence = lambda: scope["evidence"](api, pr)
        source = add("pr-gates", "pr-lint", "gitleaks")
        size = add("pr-size", "pr-size-gate / gate")[0]
        edit = add("pr-gates", "pr-lint")
        self.assertIsNone(evidence())
        ignored = dict(edit[0], id=31, name="pr-gates ignored edit (scan)", conclusion="skipped")
        edit.append(ignored)
        self.assertEqual(evidence()["gitleaks"], (1, 1, 11))
        expression = self.edit_expression(scope["CLOSED_EDIT"], "gitleaks", scope["IGNORED"]["gitleaks"])
        for name in (expression, "$" + "{{ " + expression + " }}"):
            with self.subTest(name=name), patch.dict(ignored, name=name):
                self.assertEqual(evidence()["gitleaks"], (1, 1, 11))
            with self.subTest(name=name), patch.dict(ignored, name=name, conclusion="failure"):
                with self.assertRaisesRegex(ValueError, "gitleaks concluded failure"):
                    evidence()
        runs[1].update(status="in_progress", conclusion=None)
        self.assertEqual(evidence()["pr-size-gate / gate"], (2, 1, 20))
        size["status"] = "queued"
        self.assertIsNone(evidence())
        size.update(status="completed", conclusion="failure")
        self.assertIsNone(evidence())
        size["conclusion"] = "success"
        runs[1]["run_attempt"] = 2
        self.assertIsNone(evidence())
        runs[1].update(run_attempt=1, status="completed", conclusion="success")
        runs[0]["run_attempt"] = 2
        rerun = dict(source[1], id=12, run_attempt=2, status="queued")
        source.append(rerun)
        self.assertIsNone(evidence())
        rerun["status"] = "completed"
        self.assertEqual(evidence()["gitleaks"], (1, 2, 12))
        for job, field, error in [(size, "conclusion", "concluded failure"), (rerun, "head_sha", "identity mismatch")]:
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, error):
                job[field], before = "failure", job[field]
                try:
                    evidence()
                finally:
                    job[field] = before


if __name__ == "__main__":
    main()
