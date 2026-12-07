# Scripts

> For maintainers.

Repository tooling lives in `ci/` (build helpers, product checks, the test-database role), `bin/` (operator CLIs: smoke, moderator checks, staging seed) and `scripts/` (worktree setup, deploy, changed-file checks). Run them from the repository root with Node 24. A script that touches staging or production requires the owner's approval and prints only pass or fail results, never secret values.
