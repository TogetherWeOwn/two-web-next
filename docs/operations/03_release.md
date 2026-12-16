# Release runbook

How TWO web ships. **Every merge to `main` deploys production**, with no approval after the merge: `.github/workflows/deploy-production.yml` runs `scripts/deploy.sh`, which applies migrations, uploads a Worker version, promotes it 5% → 50% → 100% with smoke and error-rate checks (rolling back by itself on a failure), then deploys the alert Tail Worker and the Jobs Worker. What gates production is the required `Check` job and review before the merge. The deploy details are in [the runbook](../runbook.md#deploy-and-record-the-rollback-pointer).

`.github/workflows/release.yml` deploys nothing. It tags what is already live and publishes the GitHub release record.

## Production release gate

Every change needs review and a green `Check` on its exact commit before the
merge. Nobody approves it after that, because the merge deploys. A release on
hold also needs Release Reviewer's private record of every item in the hold
first. A merge does not approve seeding dates, turning cleanup on or deleting
member data. Each of those is a separate decision.

## Seven-day expiry: fix forward

Jobs deletes an unconfirmed alert email address after seven days, in the daily
pass, with cleanup off. Versions from before this rule keep those addresses.
The deploy refuses to put Jobs live over an older or unknown Jobs version until
every earlier daily pass is [accounted for](#account-for-every-earlier-daily-pass).
Nothing checks a revert or a Jobs rollback, so:

- **Fix forward.** Never merge a revert of the expiry, its tests, the `"false"`
  value of `ACCOUNT_GAME_RETENTION_ENABLED` in `wrangler.jobs.jsonc` or its
  read-back in `scripts/deploy.sh`. You can revert another change if all of
  these stay as they are on `main`.
- **Never roll Jobs back**, on production or staging, with Wrangler or the
  dashboard. Merge a corrected version instead.
- **Keep the daily cron on Jobs.** No web build has a queue or daily handler.
- **Never re-run a deploy of an older commit.** A re-run deploys the commit it
  first ran for. To redeploy, dispatch `deploy-production.yml` from `main`.

Web recovery is unchanged. `npx wrangler rollback <version-id> --name two-web-next-production --yes`
moves only web and leaves Jobs, its queues and its crons alone.

### If an older Jobs version already serves

Replace it before the next daily pass at 00:00 UTC. A deploy can take 15 minutes.
`npx wrangler deployments status --name two-web-jobs-production` shows what serves.

**First [account for every earlier daily pass](#account-for-every-earlier-daily-pass).**
That comes before every merge, dispatch, retry or fix here. Then:

1. Check the latest `main`. It must still have the expiry, its tests and `"false"`.
   `make test TEST_ARGS=test/kit-members-postgres.test.ts` must pass. It must also
   have every migration that production has applied. The deploy refuses a commit
   that lacks one before it uploads anything, and then the older Jobs keeps
   serving. If anything is missing, merge a fix that restores it. That merge
   deploys, so go to item 3.
2. Dispatch `deploy-production.yml` from `main`. It deploys web too. If web was
   rolled back from a bad release, merge a fix for that instead, or a revert that
   keeps everything listed above.
3. Wait until `deploy / production` is `success`. Jobs deploys last, so a run that
   fails before then leaves the older Jobs serving.
4. After 00:20 UTC count the overdue addresses with the query in
   [the list below](#account-for-every-earlier-daily-pass). It must return `0`.
   Then look for that pass in the
   [Jobs log](../production-jobs-handoff.md#workers-logs-readback). Anything other
   than `completed` or `empty` needs a fix before the next midnight. Only half of
   the runs are logged.

**If an older version served at 00:00 UTC again,** account for that pass too, then
start again at item 1 on the latest `main`. An earlier test, review or `Check` does
not count for a new commit.

#### Account for every earlier daily pass

Do this before every merge, dispatch, retry or fix in the sections above and below,
if an older Jobs version or one you cannot identify may have served at any 00:00 UTC
that is not accounted for yet. Do it also if a version with cleanup on served later.
Wait until after 00:20 UTC:

1. [Check for deleted saves](#check-for-deleted-saves) before anything else. If it
   does not clear every one of these passes, stop here.
2. An operator with authorized read-only database access counts the overdue
   addresses now. This is the query of the daily pass. It returns one number and
   no member data, and covers all earlier passes:

   ```sql
   SELECT count(*) AS overdue FROM member_alert_emails
   WHERE confirmed_at IS NULL
     AND expires_at <= date_trunc('day', statement_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
   ```

   It includes addresses that expired at 00:00 exactly. The next pass also deletes
   those that expire until then.
3. If the count is not `0` or you cannot read it, stop until there is deletion
   authority that covers this backlog. The corrected Jobs version deletes it in
   its next daily pass. The deploy also needs a number it can read itself.
4. Release Reviewer sets a last merge time for today, and decides in advance what
   happens to the backlog if the deploy ends after 00:00 UTC. Without both, do not
   merge, re-run or dispatch.
   Then Release Reviewer sets the variable `JOBS_HANDOVER_CLEARED` in the GitHub
   `production` environment to today's UTC date, the number of addresses that may
   be deleted, the last merge time and the date of the oldest pass that is not
   accounted for. `2026-12-15 0 22:00 2026-12-13` is an example and approves
   nothing. The variable holds for that first date only.

The deploy refuses to start without this. It repeats the check for deleted saves and
the count by itself, and checks everything again right before Jobs. It refuses Jobs
from 23:45 UTC, or if 00:00 UTC has passed, and allows five minutes to deploy it. So
a merge in time whose deploy runs late leaves the older version serving, and that
version runs the next pass.

**That is only safe if its cleanup is off.** Then it deletes neither saves nor
addresses, however long a decision takes. With cleanup on it deletes both, confirmed
addresses of inactive members included, and no refusal here prevents that. So run
[the check for deleted saves](#check-for-deleted-saves), which reads the cleanup
value of the version that serves, before every rollout, after every refusal and
before 00:00 UTC. If it is not exactly
`"false"`, or you cannot read it, do not start a rollout. Tell Release Reviewer and
Privacy & Legal at once, before 00:00 UTC.

**If a corrected version already serves, or may serve, after a pass that is not
accounted for,** do items 1 to 3 at once, whatever the time, and the count again
after 00:20 UTC. That version deletes the backlog at the next 00:00 UTC. Holding
merges does not stop it, and nothing in this repository can pause it. Only
authority that arrives earlier or a separately authorized stop of the pass helps,
and no such stop is approved. Tell Release Reviewer and Privacy & Legal at once.
The deploy refuses to create this state. Never change Jobs in any other way.

#### Check for deleted saves

A pass with cleanup on can remove saves, alerts, editions and confirmed addresses of
inactive members for good. Only one thing clears this check: every Jobs version
that could have run a pass had cleanup exactly `"false"`.

**Never clear it with totals,** not even with equal ones from a backup. A member who
comes back can add a save, an alert or an edition that hides a lost one. The
[Jobs log](../production-jobs-handoff.md#workers-logs-readback) cannot clear it
either. Only half of the runs are logged, and `completed` does not say what was
deleted.

1. Run this on the latest `main`, with `CLOUDFLARE_ACCOUNT_ID` and
   `CLOUDFLARE_API_TOKEN`. It changes nothing and reads no member data:

   ```bash
   FIRST_PASS= # UTC date of the oldest pass that is not accounted for, as 2026-12-13
   MAY_SERVE_AGAIN= # any other Jobs version that traffic could go back to
   node ci/jobs-handover.mjs saves "$FIRST_PASS" $MAY_SERVE_AGAIN || echo "STOP: saves may be deleted"
   ```

   It starts with the version that already served at 23:50 UTC before that pass and
   ends now, because a pass can start long after 00:20 UTC. It includes every share
   of split traffic, every switch and every rollback.
2. Confirm in Cloudflare's audit log that nobody deleted a Jobs deployment in that
   period. The list does not show such a gap.
3. **Stop unless the last line starts with `Cleanup was off` and item 2 is
   confirmed.** A version with another value, a hidden or unreadable one and a
   history that is too short all mean stop. Do not count the backlog, merge, re-run,
   dispatch or retry. Tell Release Reviewer and Privacy & Legal at once.
4. Run it again right before every start, and after any change to Jobs, also a
   secret, a variable or a failed deploy. An earlier result then counts for nothing.
   If the deploy needs `JOBS_HANDOVER_CLEARED`, it repeats item 1 from the date in
   it, but not item 2.
5. Keep the output privately as evidence, never in an issue, a pull request or a
   public log.

No version from this repository deletes saves with the value `"false"`. After a
stop, keep every backup. Any comparison or recovery first needs its own review. It
has to work with individual records, confirmed addresses included. Do not open
member records for this check.

A pass with cleanup on also deletes the overdue addresses. So a count of `0` after
it does not show that nothing was lost. If that version still serves, it deletes
more at the next 00:00 UTC. Turning cleanup off on the serving Worker is a
separately authorized action.

**Never merge, re-run or dispatch late, not even a fix.** This holds for every
deploy while an older or unknown Jobs version serves, or served since the last
00:00 UTC. A release that failed stays in `main`. So the next merge of anything, even
of one document, deploys it again. Without a last merge time for today, do none of
the three. At that minute it is already too late. If any other limit is earlier, it
wins. Run this right before you start, with the recorded time:

```bash
LAST_MERGE_TIME= # today's time in UTC from Release Reviewer, as HH:MM
now=$(date -u +%H:%M:%S)
if [[ $LAST_MERGE_TIME =~ ^([01][0-9]|2[0-3]):[0-5][0-9]$ && $now > 00:20:00 && $now < $LAST_MERGE_TIME:00 ]]; then
  echo "$now UTC, before $LAST_MERGE_TIME"
else
  echo "STOP: do not merge, re-run or dispatch"
fi
```

It only checks the clock. If you miss the time, wait until after 00:20 UTC. Then
[account for that pass](#account-for-every-earlier-daily-pass) and start again.
If you cannot tell what served then, treat it as an older version.

## Hold the release with migration 1060

A later release applies migration 1060 and records a date at every sign-in, even
with cleanup off. **Nothing automated holds that merge.** Release Reviewer merges
it only with a private record of each item, in this order:

1. The release that publishes Privacy Policy v16 has deployed. Its merge commit,
   or a later `main` commit that contains it, shows `deploy / production` as
   `success`. Do not merge the 1060 release while that deploy runs or waits.
   GitHub keeps one waiting run and cancels the older one, so v16 might first
   reach members together with the recording.
2. One web version that publishes v16 serves 100% of traffic, as shown by
   `npx wrangler deployments status --name two-web-next-production`. Record when that
   started and wait **more than one hour**, because copies of the earlier notice
   can be cached for an hour. Then check both forms. Both lines must print:

   ```bash
   for path in /privacy /privacy.md; do
     body=$(curl -fsS "https://togetherweown.com$path") &&
       grep -q 'Version 16' <<<"$body" &&
       grep -q 'Your last sign-in date' <<<"$body" && echo "$path shows v16"
   done
   ```

3. Privacy & Legal has reviewed the separate sign-in date disclosure after that
   check. An earlier sign-off does not count.
4. Everyone who runs [member erasure](../member-erasure.md) has a checkout that
   includes migration 1060 and will use only that one once it is applied, even
   after a web rollback. An older command reports success and leaves the date
   behind.
5. Cleanup is still off. The latest production deploy passed its read-back.

**If the notice changes or web goes back to an earlier notice, start again at
item 1,** before the merge and before seeding.
That means a successful deploy, one web version on all traffic, the full wait of
more than one hour, both live forms with the date disclosure and a new
Privacy & Legal review, every time. If a later notice replaced v16, look for its
version number.

Repeat items 1 to 3 with a new review before anyone seeds dates, even if nothing
changed. Seeding also has its own, separate wait of more than 24 hours until
sessions from older web versions have ended.

## What is checked for you

Automatic:

- Each production deploy sets cleanup to `"false"`, reads it back from the live
  Jobs version and fails if it differs. It reports. It does not undo anything.
- A web version that fails at 5%, 50% or 100% is replaced by the previous one.
  Jobs is not touched.
- `Check` fails a change that breaks the seven-day expiry but keeps its tests.
- The deploy refuses to put Jobs live over an older or unknown Jobs version until
  every earlier pass is [accounted for](#account-for-every-earlier-daily-pass).
  It looks at every version that served from the last 00:00 UTC until now. If
  it needs a clearance, it also refuses every version since the oldest open pass
  whose cleanup is not exactly `"false"`. This refusal comes before migrations and
  before any traffic moves. It also applies if the deploy cannot tell what the
  serving version does.

Only an operator prevents:

- A revert that removes the expiry together with its tests.
- Setting `JOBS_HANDOVER_CLEARED` with a first pass that is too late or without
  deletion authority. The deploy repeats the check for deleted saves only from that
  date. It cannot see an older open pass or a deployment that somebody deleted.
- A Jobs rollback, or a re-run of an older deploy. If it already happened,
  [replace the older Jobs](#if-an-older-jobs-version-already-serves).
- Merging the 1060 release too early, seeding too early or erasing with an older
  checkout.

## The deploy

| Part | Where |
| --- | --- |
| Trigger | push to `main`, or a manual `workflow_dispatch` from `main` to redeploy it |
| Environment | `production`: deployment branch policy `main` only, no reviewers, no wait timer |
| Concurrency | `two-web-next-production`, never cancelled; 15-minute timeout |
| Result | a `deploy / production` commit status on the merge commit |
| Migrations | applied by the deploy, expand-only: `Check` fails a PR that drops or renames a table or column or adds a `NOT NULL` column without a default ([db-migrations](../db-migrations.md#apply-web-migrations)) |

Roll back by fixing forward: merge a fix and it deploys. A revert deploys too, so it must [keep the seven-day expiry](#seven-day-expiry-fix-forward). A failed promotion already restored the previous web version, and `npx wrangler rollback <version-id> --name two-web-next-production --yes` puts a web version back at once. Never use it for Jobs.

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

- A deploy that fails before web passes its 100% check leaves the previous web version live. If it fails later, in Tail, Jobs or the cleanup read-back, the new web version stays live and Jobs may be the previous version. Fix the cause and merge. Re-run the failed run only if its commit is still the latest on `main`, because a re-run [deploys its own commit](#seven-day-expiry-fix-forward). If an older or unknown Jobs version serves, or served since the last 00:00 UTC, first [account for every earlier pass](#account-for-every-earlier-daily-pass) and stay within the last merge time.
- A failed publisher is never cancelled by a newer run. Fix the cause and re-run the failed jobs.
- A release stuck as a draft holds no tag. Delete it and start again.
- If the finalize push fails five times, make the version bump by hand with `node .github/scripts/set-release-version.cjs X.Y.Z`.
