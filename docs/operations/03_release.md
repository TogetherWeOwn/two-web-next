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
Nothing checks this before a revert, a re-run or a plain Jobs rollback, so:

- **Fix forward.** Never merge a revert of the expiry, its tests, the `"false"`
  value of `ACCOUNT_GAME_RETENTION_ENABLED` in `wrangler.jobs.jsonc` or its
  read-back in `scripts/deploy.sh`. You can revert another change if all of
  these stay as they are on `main`, together with:
  - the [full migration history](../db-migrations.md#revert-a-release-that-applied-a-migration)
  - the notice, at Privacy Policy v16 or later
  - the current [member erasure command](../member-erasure.md#after-migration-1060)
    and its tests
- **Never roll Jobs back except through the checked switch** in step 3 of
  [Roll back past the sign-in dates](../jobs-handoff.md#roll-back-past-the-sign-in-dates).
  Never use a plain `wrangler rollback` or the dashboard for Jobs, on production
  or staging.
- **Keep the daily cron on Jobs.** No web build has a queue or daily handler.
- **Never re-run a deploy of an older commit.** A re-run deploys the commit it
  first ran for. To redeploy, dispatch `deploy-production.yml` from `main`.

Web recovery moves only web and leaves Jobs, its queues and its crons alone. Use
the [web rollback](../runbook.md#worker-rollback), which starts with the sign-in
date steps.

### If an older Jobs version already serves

Replace it before the next daily pass at 00:00 UTC. A deploy can take 15 minutes.
`npx wrangler deployments status --name two-web-jobs-production` shows what serves.

**First [account for every earlier daily pass](#account-for-every-earlier-daily-pass).**
That comes before every merge, dispatch, retry or fix here. Then:

1. Check the latest `main`. Run `prove` from step 3 of
   [Roll back past the sign-in dates](../jobs-handoff.md#roll-back-past-the-sign-in-dates)
   for `two-web-jobs-production` on its exact commit, without a version. It must
   pass and `wrangler.jobs.jsonc` must still say `"false"`. `main` must also have
   every migration that production has applied, 1060 included. The deploy refuses
   a commit that lacks one before it uploads anything, and then the older Jobs
   keeps serving. If anything is missing, merge a fix that restores it. That merge
   deploys, so read item 2 first.
2. Dispatch `deploy-production.yml` from `main`. It deploys web too, and this
   release records sign-in dates. If web went back to an earlier notice or to a
   version that does not record them, finish the [notice steps](#before-rolling-out-sign-in-dates)
   first. If that cannot be done before 00:00 UTC, stop here and follow
   [the exception below](#if-the-notice-cannot-be-finished-in-time) instead. If web
   was rolled back from a bad release, first merge a fix for that too, or a revert
   that keeps everything listed above.
3. Wait until `deploy / production` is `success`. Jobs deploys last, so a run that
   fails before then leaves the older Jobs serving.
4. [Confirm the next daily pass](../jobs-handoff.md#roll-back-past-the-sign-in-dates).
   The count of overdue addresses must be `0`.

**If an older version served at 00:00 UTC again,** account for that pass too, then
start again at item 1 on the latest `main`. Check every condition again, also
whether the notice steps now fit before the next 00:00 UTC. An earlier test, review
or `Check` does not count for a new commit.

#### Account for every earlier daily pass

Do this before every merge, dispatch, retry or fix in the sections above and below,
if an older Jobs version or one you cannot identify may have served at any 00:00 UTC
that is not accounted for yet. Do it also if a version with cleanup on served later.
Wait until after 00:20 UTC:

1. [Check for deleted saves](#check-for-deleted-saves) before anything else. If it
   does not clear every one of these passes, stop here.
2. Count the overdue addresses now with
   [the query for the daily pass](../jobs-handoff.md#roll-back-past-the-sign-in-dates).
   It returns one number and no member data, and covers all earlier passes. It
   includes addresses that expired at 00:00 exactly. The next pass also deletes
   those that expire until then, as the notice says.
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
addresses of inactive members included, and no refusal here prevents that. So read
the cleanup value of the version that serves, with the read-back in
[step 1 of the Jobs guide](../jobs-handoff.md#roll-back-past-the-sign-in-dates),
before every rollout, after every refusal and before 00:00 UTC. If it is not exactly
`"false"`, or you cannot read it, do not start a rollout. Tell Release Reviewer and
Privacy & Legal at once, before 00:00 UTC.

**If a corrected version already serves, or may serve, after a pass that is not
accounted for,** do items 1 to 3 at once, whatever the time, and the count again
after 00:20 UTC. That version deletes the backlog at the next 00:00 UTC. Holding
merges does not stop it, and nothing in this repository can pause it. Only
authority that arrives earlier or a separately authorized stop of the pass helps,
and no such stop is approved. Tell Release Reviewer and Privacy & Legal at once.
The deploy and the checked switch refuse to create this state. Never change Jobs
in any other way.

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
more at the next 00:00 UTC. [Turning cleanup off](../jobs-handoff.md#roll-back-past-the-sign-in-dates)
on the serving Worker is a separately authorized action.

#### If the notice cannot be finished in time

Use this only if an older Jobs version serves, every earlier pass is
[accounted for](#account-for-every-earlier-daily-pass), web went back as in item 2
and the notice steps cannot be finished before 00:00 UTC. Replace the older Jobs with a
[revert of only the sign-in date write](../db-migrations.md#revert-a-release-that-applied-a-migration).
It keeps the expiry and records nothing.

Every other revert needs step 1 of
[Roll back past the sign-in dates](../jobs-handoff.md#roll-back-past-the-sign-in-dates)
before the merge. Here the older Jobs version cannot pass that read-back. This
deploy is what sets cleanup to `"false"`. So step 1, and only step 1, moves to
right after the deploy:

1. Hold every other merge and any seeding. Do step 2 of that guide now. If a start
   exists, its interruption must be recorded before the merge. If you cannot
   confirm that, stop.
2. Meet every other condition before the merge: everything in the list above, with
   `"false"` in `wrangler.jobs.jsonc`, the checks in the revert guide, `prove` for
   `two-web-jobs-production` on the exact commit, review and a green `Check`. If
   web was rolled back from a bad release, put that fix in the same change. On its
   own it would deploy a `main` that records dates. Web must already serve a
   version that shows Privacy Policy v16 or later and records none. If it records,
   or may, the deploy refuses to start. Then
   [switch web first](../jobs-handoff.md#stop-recording-sign-in-dates). If traffic
   is split, [end that first](../jobs-handoff.md#end-split-or-unknown-web-traffic).
3. Merge. The deploy moves web first, without the date write. Then it deploys Jobs
   with cleanup `"false"` and reads that back. Wait until `deploy / production` is
   `success`. Do not cancel it to save time. That can leave traffic split or Jobs
   unknown.
4. Run the step 1 read-back immediately. It must print `true` and name the Jobs
   version from this deploy. Then do the rest of step 1.
5. **Stop if the deploy fails, or if the read-back prints anything but `true`,
   names no version or names a version other than the one this deploy uploaded.**
   A missing or different version means stop even if it prints `true`. The line in
   the deploy log that starts with `Retention readback` and says `serves 100%` names
   the right one. After a failed
   web check, web is back on the version it served before, which records no dates.
   Treat cleanup as on and the older Jobs as still serving. Do not seed, record dates
   again, roll Jobs back or merge anything except the fix. Fix forward before
   00:00 UTC and within the limit below, with everything in item 2, then repeat
   items 3 and 4. If 00:00 UTC has passed, account for that pass first. If the
   deploy stopped with a `Jobs handover:` line, Jobs was not changed.
6. Only after item 4 passes, confirm the next daily pass as in item 4 of the list
   above. Record dates again only through step 5 of that guide.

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

## Before rolling out sign-in dates

The release with migration 1060 starts recording a date at every sign-in, even
with cleanup off and for members without lists. Keep that date only for
inactivity cleanup until erasure. The notice has to come first. **Nothing
automated holds this merge.** The deploy only refuses to start recording before
item 6 is done. It cannot see the notice or the review. Release Reviewer records
each item privately, in this order:

1. Deploy the release that publishes Privacy Policy v16. Its merge commit, or a
   later `main` commit that contains it, must show `deploy / production` as
   `success`, and one web version that publishes v16 must serve 100% of traffic
   (`npx wrangler deployments status --name two-web-next-production`). Record
   when that started. Do not merge the 1060 release while that deploy runs or
   waits. GitHub keeps one waiting run and cancels the older one, so v16 might
   first reach members together with the recording.
2. Wait more than one hour after that one web version reached 100%. Exactly 60
   minutes is not enough. Every newer web version starts the hour again, even if
   it also shows v16, and so does a rollback. `/privacy` and `/privacy.md`
   can be sent with `Cache-Control: public, max-age=3600`, so a browser or proxy
   may show the earlier notice for up to one hour. A check that shows v16 does not prove
   that older copies have expired.
3. After that wait, check both forms on the live site and get a new Privacy &
   Legal review of the separate date disclosure. An earlier sign-off does not
   count. Both lines must print:

   ```bash
   for path in /privacy /privacy.md; do
     body=$(curl -fsS "https://togetherweown.com$path") &&
       grep -q 'Version 16' <<<"$body" &&
       grep -q 'Your last sign-in date' <<<"$body" && echo "$path shows v16"
   done
   ```

4. Deploy `ACCOUNT_GAME_RETENTION_ENABLED` as exactly `"false"` in its own
   earlier merge and [verify that cleanup is off](../jobs-handoff.md#roll-back-past-the-sign-in-dates).
   Jobs deploys last, so a failed promotion would not deliver it.
5. Everyone who runs [member erasure](../member-erasure.md#after-migration-1060)
   has a checkout that includes migration 1060 and will use only that one once
   it is applied, even after a web rollback.
6. Merge the release with migration 1060. Hold it if any evidence is missing.
   Just before the merge, Release Reviewer clears the web deployment that serves.
   That means setting the variable `SIGN_IN_DATES_CLEARED_DEPLOYMENT` in the
   GitHub `production` environment to the ID this prints:

   ```sh
   npx wrangler deployments status --name two-web-next-production --json |
     jq -er 'select(.versions | length == 1 and .[0].percentage == 100) | .id'
   ```

   The deploy starts recording only on that deployment, and only after it has
   served for more than an hour. Every deploy, rollback and secret change makes a
   new deployment and ends the clearance, also a deploy that fails and goes back.
   Then do items 1 to 3 again before you set the new ID.

**Every restart of recording needs this whole order first, not only the first
start.** Recording restarts when the web version that serves does not record
sign-in dates and the next one does. It can happen by a merge, by removing a
revert of the date write, by a redeploy or re-run, or by a web version switch.
Finish steps 1 to 5 before any of these, even if both versions show v16. Then
clear the deployment as in step 6.

Recording is continuous only if the web version that serves all traffic and the
one that replaces it both record dates. Then this order does not apply.
[Check both commits](../jobs-handoff.md#roll-back-past-the-sign-in-dates). If
traffic is split or you cannot check one of them, treat it as a restart. Step 1
needs one version on all traffic, so first
[end the split](../jobs-handoff.md#end-split-or-unknown-web-traffic).

**If the notice changes or web is rolled back, start again at step 1,** before
the first start, before any restart and before seeding. A failed deploy that went
back by itself counts as a rollback.
That means a successful deploy, one web version on all traffic, the full wait of
more than one hour, both live forms with the date disclosure and a new
Privacy & Legal review, every time. If a later notice replaced v16, look for its
version number.

Before seeding dates, confirm steps 1 to 3 again for the web version that serves
then, with another new Privacy & Legal review, even if nothing changed.
Separately, drain all older issuers, wait more than 24 hours for their sessions
to expire and drain their in-flight writes. That wait does not replace the notice
wait. Follow the
[Jobs handoff](../jobs-handoff.md#establish-the-account-retention-start)
for coverage, interruption, recovery and the separate activation decision.

## What is checked for you

Automatic:

- Each production deploy sets cleanup to `"false"`, reads it back from the live
  Jobs version and fails if it differs. It reports. It does not undo anything.
- A web version that fails at 5%, 50% or 100% is replaced by the previous one.
  Jobs is not touched.
- `Check` fails a change that breaks the seven-day expiry but keeps its tests.
- The deploy refuses a commit that lacks an applied migration, before it uploads
  anything.
- The deploy refuses to start recording sign-in dates on a web deployment that is
  not [cleared](#before-rolling-out-sign-in-dates). While web records none and
  `main` would, that stops every deploy, also an unrelated fix. Finish the order,
  or merge a [revert of only the date write](../db-migrations.md#revert-a-release-that-applied-a-migration).
- The deploy refuses to replace a web version that records sign-in dates with one
  that does not, because a failed check would start the recording again.
  [Switch web first](../jobs-handoff.md#stop-recording-sign-in-dates).
- The deploy refuses to put Jobs live over an older or unknown Jobs version until
  every earlier pass is [accounted for](#account-for-every-earlier-daily-pass).
  It looks at every version that served from the last 00:00 UTC until now. If
  it needs a clearance, it also refuses every version since the oldest open pass
  whose cleanup is not exactly `"false"`.
- All these refusals come before migrations and before any traffic moves. They also
  apply if the deploy cannot tell what the serving version does.

Only an operator prevents:

- Merging the 1060 release, restarting recording in any way or seeding dates
  before the notice steps above are done. Neither `wrangler rollback` nor the
  start statement checks the notice, nor does the dashboard. The deploy checks
  only the clearance, so a clearance given too early lets recording start too early.
- Setting `JOBS_HANDOVER_CLEARED` with a first pass that is too late or without
  deletion authority. The deploy repeats the check for deleted saves only from that
  date. It cannot see an older open pass or a deployment that somebody deleted.
- A plain `wrangler rollback` of Jobs. The proof and the switch block in the
  [Jobs guide](../jobs-handoff.md#roll-back-past-the-sign-in-dates) work only if
  you use them. If it already happened,
  [replace the older Jobs](#if-an-older-jobs-version-already-serves).
- A revert that keeps the migration but removes the expiry together with its
  tests.
- A re-run of an older deploy that already contains migration 1060.
- [Erasing with an older checkout](../member-erasure.md#after-migration-1060),
  which reports success and leaves the date behind.

## The deploy

| Part | Where |
| --- | --- |
| Trigger | push to `main`, or a manual `workflow_dispatch` from `main` to redeploy it |
| Environment | `production`: deployment branch policy `main` only, no reviewers, no wait timer |
| Concurrency | `two-web-next-production`, never cancelled; 15-minute timeout |
| Result | a `deploy / production` commit status on the merge commit |
| Migrations | applied by the deploy, expand-only: `Check` fails a PR that drops or renames a table or column or adds a `NOT NULL` column without a default ([db-migrations](../db-migrations.md#apply-web-migrations)) |

Roll back by fixing forward: merge a fix and it deploys. A revert deploys too, so it must [keep the seven-day expiry](#seven-day-expiry-fix-forward) of unconfirmed alert addresses, its tests and the `"false"` cleanup value with its read-back. Never roll Jobs back except through the checked switch in the [Jobs guide](../jobs-handoff.md#roll-back-past-the-sign-in-dates). A revert must also keep the full migration history and the files that check it, including the current `test/up.test.ts`, the notice at Privacy Policy v16 or later and the current member erasure command. See [reverting a migrated release](../db-migrations.md#revert-a-release-that-applied-a-migration).

**Once migration 1060 is applied, first follow [Roll back past the sign-in dates](../jobs-handoff.md#roll-back-past-the-sign-in-dates)** for a revert or a manual rollback. Going back to code that does not record sign-ins, without cleanup off and the interruption recorded, can later delete the saves of members who just signed in. Then `npx wrangler rollback <version-id> --name two-web-next-production --yes` puts an earlier version back at once.

A failed promotion restores the previous version by itself, before you can act. Read [what to do after a deploy fails](../jobs-handoff.md#after-a-deploy-fails-on-its-own). Never roll web back past the release that first served Privacy Policy v16.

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
2. Create an environment named `production` whose only protection is a deployment branch policy admitting `main`. Give it `PRODUCTION_CLOUDFLARE_ACCOUNT_ID`, `PRODUCTION_CLOUDFLARE_API_TOKEN`, `PRODUCTION_DATABASE_URL` and `PRODUCTION_MIGRATION_IDENTITY_SHA256`. Leave `SIGN_IN_DATES_CLEARED_DEPLOYMENT` unset until the [notice steps](#before-rolling-out-sign-in-dates) are done, and `JOBS_HANDOVER_CLEARED` until every earlier daily pass is [accounted for](#account-for-every-earlier-daily-pass).
3. The `staging` environment holds the staging Cloudflare credentials the previews use. Its deployment branch policy admits `main` and `refs/pull/*/merge`.
4. Optional: add `DISCORD_RELEASE_WEBHOOK_URL` for announcements.

## Recovering

- A failed deploy does not always leave the previous version live. See [what serves after each failure](../jobs-handoff.md#after-a-deploy-fails-on-its-own). Fix the cause and merge. Re-run the failed run only if its commit is still the latest on `main`, because a re-run deploys the commit it first ran for. Otherwise dispatch `deploy-production.yml` from `main`. If an older or unknown Jobs version serves, or served since the last 00:00 UTC, first [account for every earlier pass](#account-for-every-earlier-daily-pass) and stay within the last merge time. If that deploy restarts the recording of sign-in dates, finish the [notice steps](#before-rolling-out-sign-in-dates) again first.
- A failed publisher is never cancelled by a newer run. Fix the cause and re-run the failed jobs.
- A release stuck as a draft holds no tag. Delete it and start again.
- If the finalize push fails five times, make the version bump by hand with `node .github/scripts/set-release-version.cjs X.Y.Z`.
