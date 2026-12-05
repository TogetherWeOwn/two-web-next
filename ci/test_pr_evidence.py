from copy import deepcopy
from functools import partial
import json
from pathlib import Path
import unittest

from pr_evidence import BOT, MARKER, pages, publish, route, select_runs

FIXTURES = json.loads(Path(__file__).with_name("fixtures").joinpath("pr-evidence-metadata.json").read_text())
HEAD, NEXT = FIXTURES["pull"]["head"]["sha"], "b" * 40


class EvidenceTest(unittest.TestCase):
    def setUp(self):
        self.pr = deepcopy(FIXTURES["pull"])
        self.comments, self.timeline, self.runs, self.jobs, self.siblings = [], [], [], [], []
        self.reads = self.move_on_read = 0
        self.publish = partial(publish, self.api, self.pr["base"]["repo"]["full_name"], 42)

    def run_record(self, run_id, **changes):
        return FIXTURES["run"] | dict(id=run_id, run_number=run_id, pull_requests=[self.pr]) | changes

    def records(self, **changes):
        run = self.run_record(101, **changes)
        job = FIXTURES["job"] | dict(run_attempt=run["run_attempt"], conclusion=run["conclusion"])
        self.runs, self.jobs = [self.run_record(100, path=run["path"]), run], [job]

    def api(self, method, path, data=None, *, paginate=False):
        if method != "GET":
            self.assertIn((method, path), (("POST", "/issues/42/comments"), ("PATCH", "/issues/comments/123")))
            if method == "POST":
                self.comments.append(dict(id=123, user=BOT))
            target = next(c for c in self.comments if c["id"] == 123)
            target.update(data)
            return target
        if path == "/pulls/42":
            self.reads += 1
            if self.reads == self.move_on_read:
                self.pr["head"]["sha"] = NEXT
            return deepcopy(self.pr)
        self.assertTrue(paginate)
        if path.startswith("/issues/42/"):
            return [self.comments if "comments?" in path else self.timeline]
        if path == "/pulls?state=all&head=contributor%3Atopic&per_page=100":
            return [[self.pr, *self.siblings]]
        runs = path.startswith(f'/actions/runs?head_sha={self.pr["head"]["sha"]}&')
        if runs:
            key, items, size = "workflow_runs", self.runs, 73
        else:
            self.assertRegex(path, r"^/actions/runs/10[12]/attempts/[12]/jobs\?")
            run_id = int(path.split("/")[3])
            key, items, size = "jobs", [job for job in self.jobs if job["run_id"] == run_id], 100
        return [{"total_count": len(items), key: items[i:i + size]} for i in range(0, len(items) or 1, size)]

    def test_pagination_stable_link_and_new_head(self):
        self.records()
        self.runs[:0] = [self.run_record(i, head_sha=NEXT) for i in range(1, 101) if i != 100] + [
            self.run_record(102, pull_requests=[self.pr | {"number": 43}])]
        self.jobs[:0] = [self.jobs[0] | dict(id=i, name="other") for i in range(1, 101)]
        self.comments.append(dict(id=12, user={}, body=MARKER + "forged"))
        self.assertRegex(self.publish(), r"\| ci-ok \| \[success\].*runs/101/attempts/1\) \| \[success\].*/job/900")
        self.pr["head"]["sha"] = NEXT
        self.runs = self.runs[-2:]
        self.assertIn("| ci-ok | missing | missing |", self.publish())
        self.assertIn(NEXT, self.comments[-1]["body"])
        self.assertEqual((len(self.comments), self.pr["body"], self.comments[-1]["id"]), (2, FIXTURES["pull"]["body"], 123))

    def test_superseded_incomplete_failed_and_skipped(self):
        for case in FIXTURES["run_cases"]:
            self.records(**case["run"])
            self.jobs = self.jobs if case["jobs"] else []
            row = next(line for line in self.publish().splitlines() if line.startswith("| ci-ok"))
            self.assertRegex(row, case["row"])
        for source, gate, witness in (("ci", "ci-ok", "static-check"), ("e2e", "e2e-ok", "browser-smoke")):
            for case in FIXTURES["readiness_cases"]:
                self.records(path=f".github/workflows/{source}.yml")
                self.jobs[0]["name"] = gate
                self.timeline = [dict(event="ready_for_review", created_at=case["ready"])]
                if case["witness"]:
                    self.jobs.append(self.jobs[0] | dict(id=901, name=witness, conclusion=case["witness"]))
                self.assertIn(f'| {case["evidence"]} |', self.publish())

    def test_retarget_and_closed_sibling_history(self):
        self.records()
        for case in FIXTURES["history_cases"]:
            self.timeline, self.siblings = case.get("timeline", []), case.get("siblings", [])
            self.assertIn(f'| {case["evidence"]} |', self.publish(), case["name"])

    def test_corrupt_pages_and_head_movement_fail_closed(self):
        self.assertRaisesRegex(ValueError, "count limit", pages, lambda *args, **kwargs: [[{}] * 100] * 10, "/pulls")
        self.runs = [self.run_record(1)] * 101
        with self.assertRaisesRegex(ValueError, "duplicate"):
            self.publish()
        self.assertIn("Evidence unavailable", self.comments[0]["body"])
        self.reads, self.move_on_read, self.runs = 0, 2, []
        self.assertIsNone(self.publish())
        self.assertNotIn(NEXT, self.comments[0]["body"])

    def test_skipped_size_review_preserves_the_measured_verdict(self):
        workflow = {"path": ".github/workflows/pr-size.yml"}
        for event, conclusion in (("pull_request_review", "skipped"),
                                  ("pull_request_review", "success"), ("pull_request", "success")):
            with self.subTest(event=event, conclusion=conclusion):
                skipped = self.run_record(102, **workflow, event=event, conclusion=conclusion)
                self.jobs = [FIXTURES["job"] | dict(run_id=102, name="pr-size-gate", conclusion="skipped")]
                for verdict in ("success", "failure"):
                    self.runs = [self.run_record(101, **workflow, conclusion=verdict), skipped]
                    self.assertEqual(select_runs(self.api, self.pr)["pr-size"], (101, 1, verdict, None))
                self.runs = [skipped]
                self.assertNotIn("pr-size", select_runs(self.api, self.pr))
                self.jobs[0]["name"] = "pr-size-gate / gate"
                self.assertEqual(select_runs(self.api, self.pr)["pr-size"], (102, 1, conclusion, None))

    def test_completion_routes_only_to_open_exact_head_prs(self):
        def api(method, path, *, paginate):
            self.assertEqual((method, path, paginate), ("GET", f"/commits/{HEAD}/pulls?per_page=100", True))
            return [[self.pr | {"state": "closed"}, self.pr | {"head": {"sha": NEXT}}], [self.pr]]

        self.assertEqual(route(api, {"number": 42}), [42])
        self.assertEqual(route(api, {"workflow_run": {"head_sha": HEAD, "pull_requests": []}}), [42])
        with self.assertRaisesRegex(ValueError, "Invalid workflow run head"):
            route(api, {"workflow_run": {"head_sha": "bad"}})
