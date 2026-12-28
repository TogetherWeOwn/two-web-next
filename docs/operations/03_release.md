# Release runbook

How TWO web ships. **A merge to `main` changes nothing in production.** Start a deploy of the head of `main` once its `Check` is green. Give the commit a `production-` tag of its own, then run the workflow on that tag. Only the GitHub App `togetherweown` and organization owners can create such a tag. `gh` uses `GH_TOKEN`, so set it to an installation token of that app first, or sign in as an owner:

```sh
tag=production-$(date -u +%Y%m%d-%H%M%S)
gh api 'repos/{owner}/{repo}/git/refs' -f ref="refs/tags/$tag" -f sha="$(gh api 'repos/{owner}/{repo}/commits/main' --jq .sha)"
gh workflow run deploy-production.yml --ref "$tag" -f operation=deploy
```

Nothing else starts `.github/workflows/deploy-production.yml`. `.github/scripts/release-gate.sh` stops the run before anything changes when `main` has moved on or its `Check` has not passed. Tag the new head and start again then; a rerun keeps the old commit. The deploy runs `scripts/deploy.sh`, which uploads web and Jobs versions, checks the fallback, applies migrations, promotes web 5% → 50% → 100% with smoke and error-rate checks (on a failure it tries to restore the previous version, [which can fail too](#roll-back-a-merge)), then deploys the alert Tail Worker and the Jobs Worker. The deploy details are in [the runbook](../runbook.md#deploy-and-record-the-rollback-pointer).

To put an earlier version back, no tag and no workflow is needed. [Clear the production queue](../runbook.md#clear-the-production-queue-before-recovery), then run this with the version [recorded before the deploy](../runbook.md#deploy-and-record-the-rollback-pointer) and [verify the recovery](../runbook.md#verify-the-recovery):

```sh
scripts/rollback.sh production web <version-id>
```

`.github/workflows/release.yml` deploys nothing. It tags a commit of `main` and publishes the GitHub release record. A tag does not prove that the commit is live; the `deploy / production` status on the commit shows a deploy.

## Production release gate

What has to be true before production changes. It depends on how the change gets there.

| Change | Before it | Evidence | Undo |
| --- | --- | --- | --- |
| **Deploy of `main`**: code, migrations and every setting in the deployed configs | Review and a green `Check` on the PR. GitHub also blocks the merge on a CodeQL error, a high-severity CodeQL alert or an open review thread. The deploy itself refuses a commit that is not the head of `main` with a green `Check` | The PR, its `Check` run, and the `deploy / production` status on the deployed commit | [Roll back a merge](#roll-back-a-merge) |
| **Feature setting the live web Worker owns**: `DEALS_*`, `GAME_REVIEWS_ENABLED` and the others matched in [`ci/production-kit-config.mjs`](../../ci/production-kit-config.mjs) | A deploy never changes these on the web Worker. An authorized operator changes them in Cloudflare, as a separate decision, once the setting's own requirements in the [configuration reference](../config.md) are met | What the setting's entry asks for, and the [Worker version to go back to](../runbook.md#deploy-and-record-the-rollback-pointer) | Put the old value back in Cloudflare. Cached pages can outlast it where the reference says so |
| **Protected operation**: `privacy-edge-attach` or `privacy-edge-detach` in `deploy-production.yml` | Run it on a `production-` tag of a commit on `main` ([commands](../runbook.md#privacy-document-edge-route)). Any other commit stops it. Attach also checks its own conditions and stops if one is missing | The workflow run | A failed attach detaches itself. Otherwise run `privacy-edge-detach` |
| **Operation with no workflow**: a secret on the Jobs Worker | Separate authorization, then the checks in [its procedure](../production-jobs-handoff.md#least-required-secrets-operator-step-names-only) | The secret names and the check result, never values | Set the old value again, unless it leaked |
| **Protected operation**: `rotate-web-secrets` in `deploy-production.yml` | Separate authorization, a [trial on a preview](../runbook.md#try-the-rotation-on-a-preview-first), then [its procedure](../runbook.md#secret-rotation-pointer-procedure-only). Run it on a `production-` tag of the head of `main`: it deploys that commit with the new values | The workflow run and the secret names, never values | Rotate again. Restoring an older version also restores its secrets, so never do that after a leak |
| **Operation that cannot run today**: [database permission repair](../runbook.md#repair-production-migrator-permissions-at-the-1033-prefix), [the readiness projection](../db-migrations.md#install-or-remove-the-readiness-projection) | Do not start it, even with authorization. Each section says what blocks it | None | None |

- **A setting in a deployed config goes live with the next deploy.** That covers `wrangler.jobs.jsonc`
  and every setting in `web/wrangler.production.jsonc` that the live web Worker does not own.
  A PR that turns one on needs its evidence before the merge.
- **Game reviews, account game lists, price alerts and the alert mailer** need the
  [member-data release evidence](../config.md#member-data-release-evidence) in the release
  PR first. The live web Worker owns `GAME_REVIEWS_ENABLED`, so for reviews that means before
  the change in Cloudflare.
- **A step that changes the shared database**, including a migration a deploy applies, also
  holds the [shared production window](../runbook.md#shared-production-window-with-two-bot).
- **A procedure can ask for more**, such as a staging run or a 30-minute watch. Those
  steps apply to that procedure only, not to every deploy.

### Roll back a merge

1. If a smoke or error-rate check fails during the promotion, the deploy tries to put the
   previous web version back. That can fail and leave traffic split, so make the checks in
   step 3 before you merge anything. The Tail and Jobs Workers deploy after the promotion,
   so a failure there leaves the new web version live.
2. To take a bad web version out at once, first
   [clear the production queue](../runbook.md#clear-the-production-queue-before-recovery),
   because a deploy that is running or waiting can replace the version you restore. Then run
   `scripts/rollback.sh production web <version-id>` with the version
   [recorded before the deploy](../runbook.md#deploy-and-record-the-rollback-pointer).
   This also brings back the settings that version had.
   [Verify the recovery](../runbook.md#verify-the-recovery) before you allow merges again.
3. Clear the queue as in step 2 and
   [check the live version](../runbook.md#check-the-live-version), even without a rollback:
   a deploy refuses to promote while traffic is split. Then merge a fix or a revert and start
   a deploy. It deploys all three Workers. To turn off a setting that a config
   owns, merge `"false"` and deploy. If you delete the line, the live value stays.

None of these undoes a migration, a data change or a sent message. See
[migration rollback and recovery](../runbook.md#migration-rollback-and-recovery).

## Before rolling out sign-in dates

Before merging or deploying the release that introduces migration 1060 to
production, and again before seeding dates, verify that the live Privacy
Policy discloses the recorded sign-in date, in HTML and Markdown, and that
Privacy & Legal has signed off on that disclosure. Versions 16 to 18 do not
contain it. Hold the release without this evidence. Even with cleanup off,
sign-in records a date for members without lists. Keep it only for inactivity
cleanup until erasure. Before seeding, drain all older issuers, wait more
than 24 hours for their sessions to expire and drain their in-flight writes.
Follow the [Jobs handoff](../jobs-handoff.md#establish-the-account-retention-start)
for coverage, interruption, recovery and the separate activation decision.

## The deploy

Only a manual run publishes a release. [Scheduled recovery](../jobs-handoff.md#when-a-release-fails)
checks web and Jobs every 15 minutes and can restore an earlier decision. It cannot publish a new build.

| Part | Where |
| --- | --- |
| Trigger | a manual `workflow_dispatch` on a `production-*` tag, nothing else |
| Environment | `production`: a deployment rule that admits only `production-*` tags and no branch, no reviewers, no wait timer. A late run of `main` cannot put an earlier version live |
| Concurrency | `two-web-next-production`; one run at a time and up to 100 waiting, in the order they [began to wait for the lock](../runbook.md#deploy-and-record-the-rollback-pointer); a run that arrives when 100 are waiting is cancelled; 15-minute timeout |
| Result | a `deploy / production` commit status on the deployed commit |
| Migrations | applied by the deploy, expand-only: `Check` fails a PR that drops or renames a table or column or adds a `NOT NULL` column without a default ([db-migrations](../db-migrations.md#apply-web-migrations)) |

To undo a deploy, follow [Roll back a merge](#roll-back-a-merge) before you merge a fix or a revert: a failed promotion tries to restore the previous version, but that can fail. `scripts/rollback.sh production web <version-id>` puts a version back at once, after you [clear the production queue](../runbook.md#clear-the-production-queue-before-recovery).

## Previews

Label a same-repository PR `preview` to deploy it as `ts-two-web-next-pr<n>` on workers.dev (staging database, no migrations, no Discord sign-in). Removing the label or closing the PR deletes it. Staging itself no longer deploys on its own.

## Channels

Releases label a commit of `main`, live or not.

| Channel | Trigger | What it produces |
| --- | --- | --- |
| nightly | Scheduled (`17 9 * * *`) or manual `nightly` | A prerelease tagged `vYYYY.MMDD.N-nightly.RUN` (N is that day's next free counter, RUN the workflow run number), only when `main` is at least 20 hours and one commit past the last nightly |
| stable | Push a `vYYYY.MMDD.N` tag, or manual `stable` | The latest nightly's commit, tagged `vYYYY.MMDD.N` for that nightly's day. If that day already has a stable tag, N goes up by one |
| preview | Manual only | An untagged draft release for any branch, never published |

Set the repository variable `PAUSE_NIGHTLY=true` to stop scheduled nightlies. Manual runs still work.

## How a version is decided

The version comes from the tag. After a stable release, the `finalize` job pushes the version to the branch `release/record-<tag>` and opens the pull request `chore(release): prepare <tag>`. `main` records the version once that pull request merges. That merge deploys nothing.

Versions are calendar based (`YYYY.MMDD.N`). Package manifests get the same version with the month's leading zero dropped (`2026.0105.0` becomes `2026.105.0`), because semver forbids leading zeros. Keep this format: the existing tags use it.

## One-time setup

1. Keep **Allow GitHub Actions to create and approve pull requests** on under Settings > Actions > General. `finalize` opens the version pull request with the workflow's own token, so it needs no app or key.
2. Create an environment named `production` whose only protection is a deployment rule that admits `production-*` tags and no branch. Give it `PRODUCTION_CLOUDFLARE_ACCOUNT_ID`, `PRODUCTION_CLOUDFLARE_API_TOKEN`, `PRODUCTION_DATABASE_URL` and `PRODUCTION_MIGRATION_IDENTITY_SHA256`.
3. The `staging` environment holds the staging Cloudflare credentials the previews use. Its deployment branch policy admits `main` and `refs/pull/*/merge`.
4. Optional: add `DISCORD_RELEASE_WEBHOOK_URL` for announcements.

## Merging the version pull request

After a stable release, open the pull request that `finalize` prints.

1. Select **Approve workflows to run**. GitHub holds CI because a workflow opened the pull request, and drops the held runs after 30 days.
2. Review and merge it like any other change. If `main` already records a later version, close it instead.

## Recovering

- A failed deploy can leave the previous version, the new version or a split of both live. Do not re-run it. Make the checks in [Roll back a merge](#roll-back-a-merge) first. Then merge a fix and deploy it, or retry as in [Retry or redeploy](../runbook.md#deploy-and-record-the-rollback-pointer).
- A failed publisher is never cancelled by a newer run. Fix the cause and re-run the failed jobs.
- A release stuck as a draft holds no tag. Delete it and start again.
- If `finalize` fails, re-run the failed jobs. It picks up the branch and pull request it already made. If it reports that the branch holds other changes, delete or rename that branch first.
