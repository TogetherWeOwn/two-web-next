# Release runbook

How TWO web ships. **Every merge to `main` deploys production**, with no approval after the merge: `.github/workflows/deploy-production.yml` runs `scripts/deploy.sh`, which applies migrations, uploads a Worker version, promotes it 5% → 50% → 100% with smoke and error-rate checks (rolling back by itself on a failure), then deploys the alert Tail Worker and the Jobs Worker. What gates production is the required `Check` job and review before the merge. The deploy details are in [the runbook](../runbook.md#deploy-and-record-the-rollback-pointer).

`.github/workflows/release.yml` deploys nothing. It tags what is already live and publishes the GitHub release record.

## Before rolling out sign-in dates

Before merging or deploying the release that introduces migration 1060 to
production, and again before seeding dates, verify live Privacy Policy v16
in HTML and Markdown and Privacy & Legal sign-off on the separate date
disclosure. Hold the release without this evidence. Even with cleanup off,
sign-in records a date for members without lists. Keep it only for inactivity
cleanup until erasure. Before seeding, drain all older issuers, wait more
than 24 hours for their sessions to expire and drain their in-flight writes.
Follow the [Jobs handoff](../jobs-handoff.md#establish-the-account-retention-start)
for coverage, interruption, recovery and the separate activation decision.

## The deploy

| Part | Where |
| --- | --- |
| Trigger | push to `main`, or a manual `workflow_dispatch` from `main` to redeploy it |
| Environment | `production`: deployment branch policy `main` only, no reviewers, no wait timer |
| Concurrency | `two-web-next-production`, never cancelled; 15-minute timeout |
| Result | a `deploy / production` commit status on the merge commit |
| Migrations | applied by the deploy, expand-only: `Check` fails a PR that drops or renames a table or column or adds a `NOT NULL` column without a default ([db-migrations](../db-migrations.md#apply-web-migrations)) |

Roll back by fixing forward: merge a fix or a revert and it deploys. A failed promotion already restored the previous version, and `npx wrangler rollback <version-id> --name two-web-next-production --yes` puts one back at once.

## Previews

Label a same-repository PR `preview` to deploy it as `ts-two-web-next-pr<n>` on workers.dev (staging database, no migrations, no Discord sign-in). Removing the label or closing the PR deletes it. Staging itself no longer deploys on its own.

## Channels

Releases only label what is live.

| Channel | Trigger | What it produces |
| --- | --- | --- |
| nightly | Scheduled (`17 9 * * *`) or manual `nightly` | A prerelease tagged `vYYYY.MMDD.N-nightly.RUN` (N is that day's next free counter, RUN the workflow run number), only when `main` is at least 20 hours and one commit past the last nightly |
| stable | Push a `vYYYY.MMDD.N` tag, or manual `stable` | The latest nightly's commit, tagged `vYYYY.MMDD.N` for that nightly's day. If that day already has a stable tag, N goes up by one |
| preview | Manual only | An untagged draft release for any branch, never published |

Set the repository variable `PAUSE_NIGHTLY=true` to stop scheduled nightlies. Manual runs still work.

## How a version is decided

The version comes from the tag. After a stable release, the `finalize` job commits `chore(release): prepare vX.Y.Z` to `main` as the Release App, retrying a rebase up to five times, because `main` moves while the job runs. That commit deploys like any other.

Versions are calendar based (`YYYY.MMDD.N`). Package manifests get the same version with the month's leading zero dropped (`2026.0105.0` becomes `2026.105.0`), because semver forbids leading zeros. Keep this format: the existing tags use it.

## One-time setup

1. Create a GitHub App with contents write on this repository. Store `RELEASE_APP_ID` and `RELEASE_APP_PRIVATE_KEY` as secrets.
2. Create an environment named `production` whose only protection is a deployment branch policy admitting `main`. Give it `PRODUCTION_CLOUDFLARE_ACCOUNT_ID`, `PRODUCTION_CLOUDFLARE_API_TOKEN`, `PRODUCTION_DATABASE_URL` and `PRODUCTION_MIGRATION_IDENTITY_SHA256`.
3. The `staging` environment holds the staging Cloudflare credentials the previews use. Its deployment branch policy admits `main` and `refs/pull/*/merge`.
4. Optional: add `DISCORD_RELEASE_WEBHOOK_URL` for announcements.

## Recovering

- A failed deploy leaves the previous version live (the script rolls back after the first traffic change). Fix the cause and merge, or re-run the failed run.
- A failed publisher is never cancelled by a newer run. Fix the cause and re-run the failed jobs.
- A release stuck as a draft holds no tag. Delete it and start again.
- If the finalize push fails five times, make the version bump by hand with `node .github/scripts/set-release-version.cjs X.Y.Z`.
