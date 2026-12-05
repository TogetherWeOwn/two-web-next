"""Reuse successful PR checks for the exact tree tested by GitHub Actions."""

import json
import os
import re
import subprocess
from urllib.parse import urlencode

SHA = r"[0-9a-f]{40}"
CHECKS = {"ci": "ci-ok", "e2e": "e2e-ok"}


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def collection(api, path, key):
    data = api(path)
    rows = data[key]
    require(len(rows) == data["total_count"] and len({row["id"] for row in rows}) == len(rows),
            "Incomplete Actions results")
    return rows


def successful(item):
    return item["status"] == "completed" and item["conclusion"] == "success"


def find_proof(api, workflow, group, repo_id, tree):
    base = group["base_sha"]
    ref = re.fullmatch(rf"refs/heads/gh-readonly-queue/main/pr-([1-9][0-9]*)-{SHA}", group["head_ref"])
    require(ref and group["base_ref"] == "refs/heads/main" and re.fullmatch(SHA, base),
            "Unrecognized merge group")
    number = int(ref[1])
    pr = api(f"pulls/{number}")
    head = pr["head"]
    require(pr["number"] == number and pr["state"] == "open" and not pr["draft"]
            and pr["base"]["ref"] == "main" and pr["base"]["repo"]["id"] == repo_id
            and (head["repo"] or {}).get("id") == repo_id and re.fullmatch(SHA, head["sha"]),
            "No eligible same-repository PR")
    query = urlencode({"event": "pull_request", "head_sha": head["sha"], "per_page": 100})
    runs = collection(api, f"actions/workflows/{workflow}.yml/runs?{query}", "workflow_runs")
    candidates = [run for run in runs if run["event"] == "pull_request"
                  and run["path"] == f".github/workflows/{workflow}.yml"
                  and run["head_sha"] == head["sha"] and run["head_branch"] == head["ref"]
                  and (run["head_repository"] or {}).get("id") == repo_id
                  and run["created_at"] >= pr["created_at"]]
    require(candidates, "No matching PR workflow run")
    run = max(candidates, key=lambda row: row["run_number"])
    require(successful(run), "Latest PR run did not succeed")
    run_id, attempt = run["id"], run["run_attempt"]
    require(type(run_id) is int and run_id > 0 and type(attempt) is int and attempt > 0,
            "Invalid Actions run identity")
    jobs = collection(api, f"actions/runs/{run_id}/jobs?per_page=100", "jobs")
    expected = f"Tested PR {number} tree {tree}"
    if workflow == "ci":
        expected += f" base {base}"
    gates = [job for job in jobs if job["name"] == CHECKS[workflow]]
    require(len(gates) == 1, "Missing or ambiguous PR verdict")
    gate = gates[0]
    require(successful(gate) and (gate["run_id"], gate["run_attempt"], gate["head_sha"])
            == (run_id, attempt, head["sha"]), "PR verdict is stale or unsuccessful")
    proof = [step for step in gate["steps"] if step["name"] == expected]
    require(len(proof) == 1 and successful(proof[0]), "PR did not pass the required jobs on this tree")
    current = api(f"actions/runs/{run_id}")
    require(successful(current) and (current["id"], current["run_attempt"]) == (run_id, attempt),
            "The PR run changed during lookup")
    return run_id, gate["id"], head["sha"]


def main():
    workflow, repo = os.environ["SUITE"], os.environ["GITHUB_REPOSITORY"]
    event = json.load(open(os.environ["GITHUB_EVENT_PATH"], encoding="utf-8"))
    group = event["merge_group"]
    require(re.fullmatch(r"[\w.-]+/[\w.-]+", repo) and workflow in CHECKS, "Unexpected workflow")
    head, tree = subprocess.check_output(
        ["git", "rev-parse", "HEAD", "HEAD^{tree}"], text=True, timeout=5).splitlines()
    require(head == group["head_sha"] == os.environ["GITHUB_SHA"] and re.fullmatch(SHA, tree),
            "Checkout does not match the merge group")
    print(f"Merge group {head}, tree {tree}")

    def api(path):
        return json.loads(subprocess.check_output(["gh", "api", f"repos/{repo}/{path}"], timeout=10))

    run, job, pr_head = find_proof(api, workflow, group, event["repository"]["id"], tree)
    proof = f"Reusing PR head {pr_head}, tree {tree}, from https://github.com/{repo}/actions/runs/{run}/job/{job}"
    print(proof)
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as summary:
        summary.write(proof + "\n")
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        output.write("reused=true\n")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError) as error:
        print(f"Running the suite: {error}")
