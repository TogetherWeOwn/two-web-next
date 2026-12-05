"""Exercise the queue's Actions evidence lookup without GitHub or credentials."""

from pathlib import Path
from runpy import run_path
from unittest import TestCase, main

find_proof = run_path(str(Path(__file__).with_name("pr-tree-evidence.py")))["find_proof"]


class TreeEvidenceTest(TestCase):
    def setUp(self):
        self.base, self.head, self.tree = "a" * 40, "b" * 40, "c" * 40
        self.group = dict(base_sha=self.base, base_ref="refs/heads/main",
                          head_ref=f"refs/heads/gh-readonly-queue/main/pr-4-{self.base}")
        repo = {"id": 9, "owner": {"login": "Example"}}
        self.pr = dict(number=4, state="open", draft=False, created_at="2026-12-01",
                       head=dict(sha=self.head, repo=repo, ref="topic"), base=dict(ref="main", repo=repo))
        self.branch_prs = [self.pr]
        self.timeline = [{"event": "ready_for_review"}]
        passed = dict(status="completed", conclusion="success")
        self.run = dict(passed, id=1, run_number=2, run_attempt=1, event="pull_request",
                        created_at="2026-12-02", head_sha=self.head, head_branch="topic",
                        head_repository=repo, path=".github/workflows/ci.yml", pull_requests=[self.pr])
        self.step = dict(passed, name=f"Tested PR 4 tree {self.tree} base {self.base}")
        self.job = dict(passed, id=3, run_id=1, run_attempt=1, head_sha=self.head,
                        name="ci-ok", steps=[self.step])

    def api(self, path):
        if path.startswith("actions/workflows/"):
            return dict(total_count=1, workflow_runs=[self.run])
        return {"pulls/4": self.pr, "actions/runs/1": self.run,
                "pulls?state=all&head=Example%3Atopic&per_page=2": self.branch_prs,
                "issues/4/timeline?per_page=100": self.timeline,
                "actions/runs/1/jobs?per_page=100": dict(total_count=1, jobs=[self.job])}[path]

    def proof(self, workflow="ci", tree=None):
        return find_proof(self.api, workflow, self.group, 9, tree or self.tree)

    def test_exact_tree_and_base_reuse(self):
        self.assertEqual(self.proof(), (1, 3, self.head))
        with self.assertRaisesRegex(ValueError, "required jobs"):
            self.proof(tree="d" * 40)
        self.group["base_sha"] = "d" * 40
        with self.assertRaisesRegex(ValueError, "required jobs"):
            self.proof()

    def test_e2e_reuses_exact_tree_with_a_different_base(self):
        self.run["path"] = ".github/workflows/e2e.yml"
        self.job["name"] = "e2e-ok"
        self.step["name"] = f"Tested PR 4 tree {self.tree}"
        self.group["base_sha"] = "d" * 40
        self.assertEqual(self.proof("e2e"), (1, 3, self.head))

    def test_skipped_receipt_and_old_attempt_do_not_qualify(self):
        self.step["conclusion"] = "skipped"
        with self.assertRaisesRegex(ValueError, "required jobs"):
            self.proof()
        self.step["conclusion"] = "success"
        self.run["run_attempt"] = 2
        with self.assertRaisesRegex(ValueError, "stale"):
            self.proof()

    def test_run_must_be_associated_with_this_pr_to_main(self):
        for associations in ([], [dict(self.pr, base=dict(self.pr["base"], ref="other"))]):
            with self.subTest(associations=associations):
                self.run["pull_requests"] = associations
                with self.assertRaisesRegex(ValueError, "not associated"):
                    self.proof()

    def test_closed_sibling_pr_prevents_reuse(self):
        self.branch_prs.append(dict(self.pr, number=5, state="closed"))
        with self.assertRaisesRegex(ValueError, "single unchanged open PR"):
            self.proof()

    def test_base_change_and_incomplete_timeline_prevent_reuse(self):
        self.timeline.append({"event": "base_ref_changed"})
        with self.assertRaisesRegex(ValueError, "changed its base branch"):
            self.proof()
        self.timeline = [{"event": "commented"}] * 100
        with self.assertRaisesRegex(ValueError, "evidence lookup limit"):
            self.proof()


if __name__ == "__main__":
    main()
