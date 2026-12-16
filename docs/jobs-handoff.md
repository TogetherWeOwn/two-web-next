# Staging jobs handoff runbook: two-web-next → two-web-jobs

Staging-only transfer of the queue consumers and cron schedules from the web
Worker (`two-web-next`, `web/wrangler.staging.jsonc`) to the jobs Worker
(`two-web-jobs`, `wrangler.jobs.jsonc`). Same queue names, same bindings, same
payloads, same handlers (`handleQueue`/`handleScheduled` in `src/jobs/worker.ts`);
no Effect, no renames. `test/jobs-worker-config.test.ts` and
`test/jobs-handoff.test.ts` pin the split: exactly one consumer per queue and
one cron owner.

## What moves and what does not

- Moves: `consumers` for `two-sync-event` / `two-internal-action` and both
  crons (`*/10 * * * *` reconcile, `0 0 * * *` prune) to the jobs top level.
- Stays: web producers (`SYNC_EVENT_QUEUE`, `INTERNAL_ACTION_QUEUE`) in the Kit
  staging config, routes, the produce-only web `env.production`, the jobs
  `env.production`, preview envs and their disjoint queues. The production
  move is its own one-time transfer in
  [production-jobs-handoff.md](./production-jobs-handoff.md), never part of
  this staging procedure.
- Jobs top level adds only `placement` (aws:us-east-1, beside PlanetScale staging),
  `tail_consumers` (staging pager), `keep_vars`, `APP_URL`, and the staging
  `DISCORD_GUILD_ID` and `GDA_ENABLED: "false"` for price alerts; never the
  production guild and never secrets in source.

## Least-required secrets (Operator step, names only)

Provision on `two-web-jobs` with `wrangler secret put --config
wrangler.jobs.jsonc`, never in a file, PR, log or argv value:

- `BOT_ENDPOINT_URL`, `BOT_KEY_ID`, `BOT_SHARED_SECRET` — required for
  delivery. A missing value fails every bot job terminally (`BotTerminalError`,
  `queue.failing` alert, never acked as success). Confirm present before
  resuming delivery or replaying real messages. The staging deploy workflow
  enforces this fail-closed (`node ci/check-jobs-secrets.mjs` runs before the
  jobs Worker deploy and refuses when any of the three names is absent), so an
  automatic deploy after merge can never attach the jobs consumer without them.
- `QA_AUTH_TOKEN` — staging only; gates the alert-probe path through
  `qaEnabled()` with the staging `APP_URL`.

- `DISCORD_BOT_TOKEN`, `GDA_API_URL`, `GDA_API_KEY` — price alert delivery
  only; see [Price alert bindings](#price-alert-bindings). Absent, delivery
  stays off silently and every other job runs as before, so the secrets gate
  does not require them.

Do not provision on jobs: `DISCORD_CLIENT_SECRET`, `SESSION_SECRET`,
`DISCORD_MODERATOR_ROLE_IDS`, `QUEUE_RECONCILE_*` (separate authorization).
The jobs preview keeps `APP_URL https://two-web-jobs-preview.invalid` so
`qaEnabled()` stays false, and has no `DISCORD_GUILD_ID` or Discord or GDA
secret, so it never sends a price alert.

Custody (names only, never values): the three BOT names come through the
existing staging-only granted custodian path. Do not rotate or substitute a
credential to fill a gap, do not copy production or preview guild settings,
and do not provision `QUEUE_RECONCILE_*` by inference. `QA_AUTH_TOKEN` is
optional and probe-only: two older host QA-token sources disagree, so do not
pick the older file merely because it exists. Establish the current approved
staging QA source through the granted custodian before copying any probe
token, and record which source was used without pasting a value.

## Price alert bindings

The 10-minute cron owner sends price alerts (`hourlyPriceAlerts` in
`src/games/alert-send.ts`): `two-web-jobs` on staging, and
`two-web-jobs-production` after the
[production transfer](./production-jobs-handoff.md). Discord delivery stays off
unless every binding below is set on that Worker. Each missing one keeps it
off silently.

| Binding | Kind | Where it is set | Staging value or source |
| --- | --- | --- | --- |
| `DISCORD_GUILD_ID` | Public var | `wrangler.jobs.jsonc` `vars` | Staging guild, same as `web/wrangler.staging.jsonc` |
| `GDA_ENABLED` | Public var | `wrangler.jobs.jsonc` `vars` | `false` until the GDA key is issued |
| `DISCORD_BOT_TOKEN` | Secret | `wrangler secret put` | Unset until a staging-only alert bot exists; never the web token. See [the shared bot token](#the-shared-bot-token) |
| `GDA_API_URL` | Secret (https origin) | `wrangler secret put` | The TWO web staging GDA file from the Game Data API custodian |
| `GDA_API_KEY` | Secret | `wrangler secret put` | Same file: the TWO web `internal` account key |
| `ACCOUNT_GAME_LISTS_ENABLED`, `ACCOUNT_PRICE_ALERTS_ENABLED`, `STEAM_LINKING_ENABLED`, `IGDB_GAMES_ENABLED` | Public vars | `wrangler.jobs.jsonc` `vars` | Delivery prerequisites, each exactly `true`. Staging already sets `IGDB_GAMES_ENABLED` for the catalog jobs; the flag-on PR sets the other three |

The guild must be the one the bot is in. Delivery asks Discord whether
each member is still in that guild before it sends. Use the staging guild on
staging and the production guild on production, never both.

### Email delivery

The hourly email pass uses the same account flags, GDA settings and
`ALERT_STOP_SECRET` as Discord, plus `ACCOUNT_GAME_RETENTION_ENABLED=true`
and `PRICE_ALERT_MAILER` on the cron Worker. No Discord bot token is required.
It sends one message per confirmed recipient per pass, up to 40 games and 50
members per channel, within 10 minutes of the cron handler's start. A relay
2xx uses the alerts in the message. A timeout, redirect or 5xx uses those
alerts and stops the pass. A 422 keeps the alerts and skips the recipient.
Other 4xx responses keep the alerts and stop the pass.

Verify migration 1055 and the relay's [quotas and suppression](config.md#checked-worker-inventory)
before binding. With a synthetic staging account, request confirmation from
`/profile#account-games`, verify that no email alert can be saved before
confirmation, then save an alert for both channels. Test delivery, withdrawal
from the profile and from the unsubscribe link, and a later pass without a
send after withdrawal. The profile must still allow withdrawal if the relay is
unbound while the game lists are on.

### Before flag-on

The cron owner must have Workers Logs enabled and automatic traces disabled.
Discord request paths can contain member and DM channel IDs. Filter Workers
Logs for `event = "price_alert_discord"` to see the fixed step, HTTP status
(null for a transport failure), request duration and Worker release. Filter
for `event = "price_alerts"` and the `channel` field to see run totals and failures. Verify
both settings on the deployed version before testing with the staging-only
bot. Use a test member to confirm the DM and stop link, and verify that the
log entries contain only the documented fields. For error logs, also search
the [fixed messages in the log runbook](runbook-logs.md#failure-log-lines).

### Establish the account retention start

**Before merging, deploying to production or seeding any production dates,**
Release Reviewer must verify that Privacy Policy v16 is already live in HTML
and Markdown and that Privacy & Legal has signed off on its separate sign-in
date disclosure. Cached copies can show the earlier notice for one hour, so
follow the [notice order and checks](operations/03_release.md#before-rolling-out-sign-in-dates).
Record the served versions, verification time and sign-off privately. Hold the
rollout if any evidence is missing. Merging to `main` deploys automatically.

Each successful PostgreSQL sign-in records a date even with cleanup disabled,
without a roster update and without any saved items. Keep that date solely
for inactivity cleanup until member erasure. Disabling cleanup does not stop
collection. This release gate is independent of permission to activate pruning.

Apply migration 1060 before updating sign-in, erasure or Jobs. It leaves the
start empty. Keep account cleanup disabled by deploying
`ACCOUNT_GAME_RETENTION_ENABLED` as exactly `"false"`. An old roster date cannot prove
inactivity because sign-in can succeed without updating the roster. Never
infer a start from a migration, roster, session sweep, deployment log or first
observed sign-in.

1. Release Reviewer records the candidate, schema and serving versions for
   every sign-in path. Confirm OAuth, join and any enabled QA issuer use the
   atomic date write for both new and replacement sessions. Drain old versions
   and in-flight requests. Verify with synthetic accounts on the isolated
   candidate that a blocked roster refresh succeeds, a failed date write issues
   no session, and expiry removes the session while preserving the date.
   Record the last possible old issuance in UTC. Wait **more than 24 hours**
   after that point for all old session lineages to expire, then drain requests
   they authorized, including first saves. Rotation preserves the original
   session start. Reverify every issuer. If coverage was uncertain during
   the wait, restart the wait from the last possible old issuance.
2. Repeat the [notice checks](operations/03_release.md#before-rolling-out-sign-in-dates):
   both live forms have shown v16 on all traffic for more than one hour, and
   Privacy & Legal has reviewed the date disclosure again since. If the notice
   changed or web was rolled back, start the notice order again from its
   step 1. This is separate from the 24-hour wait above. The statement
   does not check this. Only after continuous coverage is verified, an
   authorized operator runs [the start statement](operations/account-retention-start.sql) once with the
   reviewed schema and a bounded transaction. It uses the database statement
   time and seeds missing dates for owners of existing lists, editions or email
   registrations in the same commit. Zero owners is a valid result. The
   runtime role can only read the start. Retain the UTC start, seeded count
   and release evidence privately. The statement refuses to start while a
   live session lacks a date covering its creation. A null result without an
   existing start means stop and investigate, even if the seed count is zero.
   Verify exactly one row with that start and no interruption. A rolled-back
   attempt changes nothing. After an uncertain commit, check the stored
   row. Retrying preserves the first committed start
   and never fills in a later missing date.
3. Before activation verify continuous coverage since that instant and check
   aggregate counts of owners without dates for each table. Investigate gaps
   without guessing dates. An absent start, recorded interruption or missing
   owner date blocks inactivity deletion. Both dates and the individual save,
   alert or confirmation must be strictly older than 12 UTC calendar months.
   The seven-day expiry of unconfirmed addresses needs neither these dates nor
   the flag.
4. Before any rollback or revert, follow
   [Roll back past the sign-in dates](#roll-back-past-the-sign-in-dates). If
   coverage breaks or becomes uncertain for another reason, do its steps 1 and 2
   at once.

The daily `model:prune` cron uses `ACCOUNT_GAME_RETENTION_ENABLED=true`
independently of the send flag. Exercise it with synthetic old and recent
accounts in staging. Include a saved edition without a wishlist entry and
verify the [same 12 UTC calendar month cutoff](retention-ledger.md) for both.
Include a successful login with a blocked roster refresh. Sweep its expired
session, then run another prune and verify the saved data survives.
Production activation requires the approved retention disclosure to be published,
Privacy & Legal Officer sign-off for wishlist and saved edition retention
and delivery logging, and the [production release gate](operations/03_release.md#production-release-gate).
Before activation record isolated hosted staging results on the exact protected
main candidate, separate proof of real sign-in coverage, and a verified backup
and restore rehearsal. The synthetic Jobs drill cannot prove issuer coverage.
Use the protected workflow for the current production cron owner. The [production handoff](production-jobs-handoff.md)
records how to verify ownership. To stop inactivity prunes, deploy the flag as
exactly `"false"` and verify it as in step 1 below. Use the rehearsed recovery if
already-deleted rows need restoring.

### Roll back past the sign-in dates

Older code does not record sign-ins and cannot signal the gap. If cleanup later
runs on the incomplete dates, it deletes the saves of members who signed in
during the gap. Wherever migration 1060 is applied, follow these steps before
any Worker rollback, any merge that removes the sign-in date write and any
move of the daily prune cron. There is [one exception](operations/03_release.md#if-the-notice-cannot-be-finished-in-time).
If an older Jobs version already serves and the notice cannot be finished before
midnight, step 1 comes right after the merge that replaces it. Step 2 still comes
first.

Check the commit that web serves now and the one you are going back to.
`revision.commit` in `https://togetherweown.com/up` names the serving commit, and
one version must serve all traffic. Fetch `main` first:

```bash
for commit in "$SERVING_COMMIT" "$TARGET_COMMIT"; do
  if [[ ! $commit =~ ^[0-9a-f]{40}$ ]] || ! git show "$commit:src/sessions.ts" "$commit:src/jobs/postgres.ts" >/dev/null 2>&1 ||
    ! notice=$(git show "$commit:src/privacy.ts" 2>/dev/null | grep -o 'POLICY_VERSION = "*[0-9]*'); then
    echo "${commit:-no commit}: CANNOT BE CHECKED"
    continue
  fi
  web=none jobs="does not check"
  git grep -q account_retention "$commit" -- src/sessions.ts && web="sign-in dates"
  git grep -q account_retention "$commit" -- src/jobs/postgres.ts && jobs="checks"
  echo "$commit: web records $web, Jobs $jobs sign-in dates, $notice"
done
```

- Web must stay at `POLICY_VERSION` 16 or later. Dates already recorded still
  need that notice. Do not roll back past it.
- **`CANNOT BE CHECKED` is never an all-clear.** It can be a missing commit, a
  version without its tag or an old checkout. Assume that such a version records
  and that it does not. So moving to it needs step 5 first, and steps 1 and 2 too.
- **Recording is continuous** only if the serving commit and the target both
  record sign-in dates. Then step 2 does not apply.
- **Recording restarts** if the serving commit does not record sign-in dates and
  the target does. That is never an ordinary rollback, even if both show v16.
  Finish step 5 before any traffic moves. Do the same if you cannot check the
  serving commit or the target.
- **If traffic is split or you cannot check the serving commit,**
  [put one checked version on all traffic](#end-split-or-unknown-web-traffic)
  first. The notice order needs that too.
- If only web goes back, recording is continuous and Jobs checks the dates, this
  is an ordinary rollback. In every other case start at step 1. A Jobs rollback
  always starts there, because the older version brings back its own variables.
- Jobs must keep the seven-day expiry of unconfirmed alert addresses, which the
  notice promises. Some versions stop it when cleanup is off. Reading the
  source cannot rule that out. Step 3 runs the commit's own daily pass instead.

**1. Turn cleanup off and prove that it stopped.** Set
`ACCOUNT_GAME_RETENTION_ENABLED` to exactly `"false"` in
`wrangler.jobs.jsonc`, under `env.production.vars` for production or the
top-level `vars` for staging, and deploy it. Do not remove the variable:
`keep_vars` retains the deployed value. This also pauses price alert emails.

On production, merge that change on its own and early. Jobs deploys last, so a
run that fails before then leaves the old value in place. If `main` cannot
reach the Jobs step, stop. Changing the variable on the serving Worker is a
separately authorized operator action.

The Worker that will own the daily prune cron after the rollback needs the
same value before the cron moves. Older code deletes without checking dates.

Read the value back from the active version. The command must print `true`:

```bash
(
  set -euo pipefail
  worker=two-web-jobs-production # two-web-jobs on staging
  version=$(npx --no-install wrangler deployments status --name "$worker" --json |
    jq -er '.versions | select(length == 1 and .[0].percentage == 100) | .[0].version_id')
  echo "serving $version" >&2
  npx --no-install wrangler versions view "$version" --name "$worker" --json |
    jq -e '[.resources.bindings[] | select(.name == "ACCOUNT_GAME_RETENTION_ENABLED") | [.type, .text]] == [["plain_text", "false"]]'
)
```

Record the serving version it names. Step 3 needs it.

A pass that is already running keeps the old value. It normally holds a
database lock until it ends. If it loses that lock connection, it can still
finish a delete, and behind a connection pooler it may go on to more. So this
check also looks for locks on the saved tables that are not plain reads. It
returns `false` from 00:00 until after 00:20 UTC, because the daily pass starts at
00:00 and Cloudflare documents a 15-minute limit for a cron run:

```sql
SELECT pg_try_advisory_xact_lock(hashtextextended('model:prune', 0))
  AND (statement_timestamp() AT TIME ZONE 'UTC')::time > '00:20'
  AND NOT EXISTS (
    SELECT 1 FROM pg_locks
    WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND relation IN ('member_game_lists'::regclass, 'member_game_editions'::regclass, 'member_alert_emails'::regclass)
      AND mode <> 'AccessShareLock' AND pid <> pg_backend_pid()
  ) AS cleanup_idle;
```

Run it, wait at least 10 seconds, then run it again on a new connection.
Cleanup statements stop after 5 seconds, so a delete that was waiting during
the first check has ended by the second. Both must return `true`. After
`false`, an error or a lost connection, start again with the first check. A
member saving a game can also cause one `false`. If it keeps returning `false`
after 00:20 UTC, or you cannot tell when the old value stopped serving, stop. Do
not move traffic.

**2. Record the interruption before older code gets any traffic.** That means
before `wrangler rollback`, and before merging a revert, because the merge
deploys. Hold any seeding. An authorized operator reads the start with the
database owner login. The runtime role cannot change it.

```sql
SELECT started_at, interrupted_at FROM account_retention_start;
```

| Result | What to do |
| --- | --- |
| The table does not exist | Migration 1060 is not applied. There is nothing to record |
| No row | There is no start. Do not add one. There is nothing to record, and step 5 restarts the wait |
| One row, `interrupted_at` empty | A start exists. Run the update below |
| One row, `interrupted_at` filled | The interruption is already recorded. Leave it |

```sql
UPDATE account_retention_start SET interrupted_at = statement_timestamp() WHERE interrupted_at IS NULL;
```

The update must report one row. Read the start again and confirm one row with
the same `started_at` and a filled `interrupted_at`. Do not continue
without that result. If older code has already served, record it now.
Cleanup must stay off until it is recorded.

**3. Check the target, then move traffic.** Each Worker version keeps the
variables it was uploaded with. `wrangler rollback` and the dashboard restore
the target's own value, so `"false"` on the serving version proves nothing about
the target. An older version that holds `"true"` starts deleting at its next
daily pass.

Prove the target before you check it. Use a clean checkout of `main` with
`DATABASE_URL` set to the [disposable test database](internals/15_testing.md).
Set `WORKER` to the Worker whose version you are going back to and `PROOF` to a
new private file outside the checkout. This reads nothing from Cloudflare:

```sh
node --import tsx ci/expiry-proof.mjs prove "$WORKER" "$TARGET_COMMIT" "$PROOF" "$TARGET_VERSION"
```

It builds the commit and runs its daily pass with cleanup off and that Worker's
other settings from the commit. It does this with no start, a running start and
the interrupted start from step 2. It writes the file only if every overdue
unconfirmed address is gone and every other address, save and session is still
there. The proof holds for that Worker, version and commit and for the checkout
you ran it from. If you update the checkout, prove it again. After `NOT PROVEN`,
do not use that version. Fix forward.

A proof has limits:

- It trusts the commit tag. Only a version that the protected deploy uploaded
  counts. Never use one that a person uploaded by hand.
- The file is not signed. Make it yourself, for this rollback.
- It runs the source without secrets, not the uploaded bundle. The check then
  compares the version's text settings and database with the commit, and refuses
  any difference. It cannot compare secrets.

**Expect a refusal for anything older than this check.** Older Jobs versions stop
the expiry when cleanup is off, and no web build has the queue and daily
handlers. Until one corrected Jobs version has replaced another, there is nothing
to go back to. Fix forward.

Then find out which Worker has the daily cron `0 0 * * *`. A version rollback
never moves it. On production `node ci/check-production-triggers.mjs` must pass,
which means Jobs has it and web has no crons. On staging
[read both schedules](runbook.md#production-trigger-reconciliation-manual-domain-safe) with the
staging names. If you cannot tell, stop.

| What you are doing | What to check |
| --- | --- |
| Going back on web only, and Jobs keeps the cron | If it restarts recording, finish step 5 first. Otherwise nothing more. Use the [Worker rollback](runbook.md#worker-rollback) |
| Going back on Jobs | The Jobs target, with the block below. On production it also refuses if an older or unknown Jobs version may have served since the last 00:00 UTC. No setting in your shell changes that. Then [account for that pass](operations/03_release.md#account-for-every-earlier-daily-pass) and use a deploy. Never use a plain `wrangler rollback`, a split deployment or the dashboard for Jobs |
| Giving the queues and crons to web | On production only the [production handoff rollback](production-jobs-handoff.md#rollback-restores-ownership-once), on staging only the [rollback below](#rollback-restores-ownership-once). Both check the web version before they pause or move anything. Never move a cron by hand |
| Merging a revert | Use a [revert that keeps the migration](db-migrations.md#revert-a-release-that-applied-a-migration) and keep the `"false"` line from step 1. Bring it up to date with `main` and run `prove` for `two-web-jobs-production` on its exact commit, without a version, before you merge. If it removes the sign-in date write and web records now, [switch web first](#stop-recording-sign-in-dates). If it brings the sign-in date write back, finish step 5 first |

Set `CURRENT_VERSION` to the serving version recorded in step 1. Keep the
`WORKER`, `TARGET_VERSION`, `TARGET_COMMIT` and `PROOF` you used above. Run the
block once to check. On production it needs `CLOUDFLARE_ACCOUNT_ID` and
`CLOUDFLARE_API_TOKEN`. It changes nothing. Run it again with `SWITCH=yes` to
switch:

```bash
(
  set -euo pipefail
  : "${WORKER:?}" "${CURRENT_VERSION:?}" "${TARGET_VERSION:?}" "${TARGET_COMMIT:?}" "${PROOF:?}"
  stop() { echo "STOP: $1" >&2; exit 1; }
  uuid='^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
  [[ $CURRENT_VERSION =~ $uuid && $TARGET_VERSION =~ $uuid && $TARGET_COMMIT =~ ^[0-9a-f]{40}$ ]] ||
    stop "use full version IDs and a full commit"
  serves() {
    npx --no-install wrangler deployments status --name "$WORKER" --json |
      jq -e --arg id "$1" '.versions | length == 1 and .[0].percentage == 100 and .[0].version_id == $id' >/dev/null
  }
  cleanup_off() {
    npx --no-install wrangler versions view "$1" --name "$WORKER" --json |
      jq -e --arg id "$1" '.id == $id
        and ([.resources.bindings[] | select(.name == "ACCOUNT_GAME_RETENTION_ENABLED") | [.type, .text]] == [["plain_text", "false"]])' >/dev/null
  }
  node ci/expiry-proof.mjs check "$WORKER" "$TARGET_VERSION" "$TARGET_COMMIT" "$PROOF" >&2 ||
    stop "the target is not proven. Nothing changed. Fix forward"
  if [ "${RECOVER:-no}" = yes ]; then
    [ "$(cat "$PROOF.switch" 2>/dev/null)" = "$CURRENT_VERSION" ] ||
      stop "this switch has not failed. Nothing changed. Run the block without RECOVER"
  else
    [ "$TARGET_VERSION" != "$CURRENT_VERSION" ] || stop "the target already serves"
    cleanup_off "$CURRENT_VERSION" || stop "the current version is not proven off. Nothing changed. Go back to step 1"
    serves "$CURRENT_VERSION" || stop "another version serves or traffic is split. Nothing changed. Go back to step 1"
  fi
  [ "$WORKER" != two-web-jobs-production ] || node ci/jobs-handover.mjs jobs >&2 ||
    stop "an earlier daily pass is not accounted for. Nothing changed, the same version still serves. Only a deploy can replace it"
  [ "${SWITCH:-no}" = yes ] || { echo "OK to switch"; exit 0; }
  echo "$CURRENT_VERSION" > "$PROOF.switch"
  npx --no-install wrangler rollback "$TARGET_VERSION" --name "$WORKER" --message "checked: cleanup off" --yes ||
    echo "wrangler reported an error, reading what serves" >&2
  if serves "$CURRENT_VERSION"; then
    rm "$PROOF.switch"
    stop "traffic did not move. Cleanup is still off. Run the block again"
  fi
  node ci/expiry-proof.mjs serving "$WORKER" "$TARGET_VERSION" "$TARGET_COMMIT" "$PROOF" >&2 ||
    stop "the switch is not proven. Treat cleanup as on and follow the steps below"
  rm "$PROOF.switch"
  echo "switched, cleanup off"
)
```

Then run the step 1 read-back again. It must name the target and print `true`.

- **The check stops before the switch.** Nothing changed and the serving version
  still has cleanup off. Do not look for another way to reach that target. A
  version without its commit tag, for example one made by a secret change, cannot
  be checked either. Fix forward: merge the fix, or a revert that keeps the
  migration, with `"false"` still in `wrangler.jobs.jsonc`. Run `prove` for
  `two-web-jobs-production` on its exact commit before you merge. After it
  deploys, repeat step 1.
- **Traffic did not move.** The earlier version still serves alone. Find out why
  Wrangler failed, then run the block again without `RECOVER`.
- **The switch is not proven.** Treat cleanup as on and run the step 1 read-back now.
  If only corrected Jobs versions served since the last 00:00 UTC, run the block again
  at once with `SWITCH=yes RECOVER=yes`. It checks the target's proof again and moves
  all traffic to it, whatever serves now. That can move traffic off a newer deploy, so
  the block refuses `RECOVER` unless `$PROOF.switch` shows that this switch failed. Then
  repeat all of step 1.
- **The block says that an earlier daily pass is not accounted for.** It changed nothing.
  The version that served before still serves and runs the next pass, with its own
  cleanup value. On production this happens if an older or unknown Jobs version, or one
  with cleanup on, may have served since the last 00:00 UTC. Do not run `RECOVER` again.
  `JOBS_HANDOVER_CLEARED` cannot help in a shell, because only the production workflow
  on `main` can count the backlog. Never imitate that workflow. Use the step 1 read-back:

  | Cleanup of the serving version | What to do |
  | --- | --- |
  | Exactly `"false"` | This version deletes no saves. If it has the expiry, it deletes the overdue addresses at 00:00 UTC, so it needs deletion authority before then. [Account for the earlier passes](operations/03_release.md#account-for-every-earlier-daily-pass), then dispatch the deploy. Only the deploy can replace this version |
  | Anything else, split or unreadable | Tell Release Reviewer and Privacy & Legal at once. This version may delete at the next 00:00 UTC. Only a separately authorized operator may set the variable to `"false"` on the serving Worker, as in step 1. Then the read-back must print `true`. Without that authority, stop. Nothing here pauses the pass. [The check for deleted saves](operations/03_release.md#check-for-deleted-saves) does not clear in either case, so do not deploy |
- **You want the earlier version back.** It needs its own proof, because it may
  not expire addresses. Make it `TARGET_VERSION`, with its commit and proof, and
  run the block. Never use a plain `wrangler rollback`.

**Confirm the next daily pass.** The proof is a rehearsal. The rollback is not
finished until the live pass has run on the target. After 00:20 UTC an operator
with authorized read-only database access counts what that pass left behind. This
returns one number and no member data:

```sql
SELECT count(*) AS left_overdue FROM member_alert_emails
WHERE confirmed_at IS NULL
  AND expires_at <= date_trunc('day', statement_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
```

It must return `0`. That can also mean that nothing was due, so look in the
[Jobs log](production-jobs-handoff.md#workers-logs-readback) for that pass's
`jobs.prune.outcome` record. It must say `completed` or `empty`. Only half of the
runs are logged. Without a record, repeat both checks after each daily pass until
there is one. If the count is higher, the record says anything else or you cannot
read the count, the target may not expire addresses. Fix forward before the next
midnight UTC.

**4. While older code serves,** keep cleanup off and both tables in place. Run
[member erasure](member-erasure.md#after-migration-1060) only from a checkout that
includes migration 1060. The older command reports success and leaves the date
behind. That section says how to repair it.

**5. Before recording restarts,** complete the whole
[notice order](operations/03_release.md#before-rolling-out-sign-in-dates) with a
new Privacy & Legal review. This applies to a merge, to removing a revert, to a
redeploy or re-run and to a web version switch, even if web showed v16 all along.
If the notice changed or web was rolled back, start it again at its step 1 with
the full wait.

- Seeding needs its own repeat of the notice checks, as in step 2 of
  [the retention start](#establish-the-account-retention-start).
- With no start, begin the 24-hour wait again after the newer version serves
  everywhere.
- With an interrupted start, nothing restarts. Running the start statement again
  returns no new start and seeds nobody. Cleanup stays off until a separate
  reviewed recovery. Never clear the interruption, move `started_at`, delete
  the row or drop either table.

#### Stop recording sign-in dates

Do this in two moves. If one deploy both stopped recording and failed a check,
its automatic rollback would start recording again. So the deploy refuses a build
that records nothing while the serving web version records, or may.

1. Do items 1 to 3 of the [emergency stop](runbook.md#emergency-stop), so that no
   deploy is running. Then do steps 1 and 2 above. In
   [that one case](operations/03_release.md#if-the-notice-cannot-be-finished-in-time)
   step 1 comes after the merge.
2. Choose the web version to go back to. It must show Privacy Policy v16 or later
   and record nothing. Normally it is the one that served just before recording
   started. The log of that deploy names it last, in `promoting <new> over <old>`.
   Check its commit with the commands above. Cloudflare can only go back to the
   100 newest versions.
3. Switch web to it with the [Worker rollback](runbook.md#worker-rollback).
   Recording has now stopped. If web already serves such a version, skip this.
4. Merge the [revert of only the date write](db-migrations.md#revert-a-release-that-applied-a-migration).
   If that release fails a check at any stage, the deploy puts the version from
   item 2 back. It records nothing either.

| What goes wrong | What to do |
| --- | --- |
| The revert is unhealthy | Stay on the version from item 2. Fix the revert and merge it again |
| The revert fails later, in normal use | Switch web back to the version from item 2. Then fix forward |
| The version from item 2 is unhealthy or no longer available | Use another version that shows v16 and records nothing |
| Traffic is split or unknown | [End that first](#end-split-or-unknown-web-traffic) |
| No healthy version records nothing | Stop and ask Release Reviewer and Privacy & Legal. Going back to a version that records is a restart and needs step 5 in full, even during an outage. Otherwise fix forward |

Keep the deploy checks in the revert. A revert of the whole release removes them
too, and then its own automatic rollback can start recording again.

#### End split or unknown web traffic

A killed deploy or a failed automatic rollback can leave web traffic split. Every
deploy then refuses to start, and the notice order cannot start either. Moving all
traffic to a version that shows Privacy Policy v16 or later and records nothing is
never a restart, so it needs no notice order. It is still a rollback:

1. Do items 1 to 3 of the [emergency stop](runbook.md#emergency-stop). Then do
   steps 1 and 2 above, with the same
   [one exception](operations/03_release.md#if-the-notice-cannot-be-finished-in-time)
   for step 1.
2. Check the commit of every serving version. Its tag in
   `npx wrangler versions view <version-id> --name two-web-next-production --json`
   starts with it. If each of them records sign-in dates, recording is continuous.
   Then the [web rollback](runbook.md#worker-rollback) to one of them that is
   healthy is enough.
3. Otherwise choose a version that shows v16 and records nothing. Take one that
   already serves part of the traffic if you can, because only that one can be
   tested before it gets all of it.
4. Set `TARGET_VERSION` and run the block. It changes nothing. Then run it again
   with `SWITCH=yes`.

```bash
(
  set -euo pipefail
  : "${TARGET_VERSION:?}"
  web=two-web-next-production site=https://togetherweown.com
  stop() { echo "STOP: $1" >&2; exit 1; }
  serving() {
    npx --no-install wrangler deployments status --name "$web" --json |
      jq -er '[.versions[] | "\(.version_id)@\(.percentage)"] | join(" ")'
  }
  before=$(serving) || stop "cannot read what serves"
  tag=$(npx --no-install wrangler versions view "$TARGET_VERSION" --name "$web" --json |
    jq -er --arg id "$TARGET_VERSION" 'select(.id == $id) | .annotations["workers/tag"]') ||
    stop "the target has no commit tag"
  [[ $tag =~ ^([0-9a-f]{40})-[0-9]+-[0-9]+$ ]] || stop "the target has no commit tag"
  commit=${BASH_REMATCH[1]}
  source=$(git show "$commit:src/sessions.ts") || stop "the commit of the target is not in this checkout"
  [[ $source != *account_retention* ]] || stop "the target records sign-in dates"
  notice=$(git show "$commit:src/privacy.ts" | grep -oP 'POLICY_VERSION = "?\K[0-9]+') || stop "the notice of the target is unknown"
  [ "$notice" -ge 16 ] || stop "the target shows Privacy Policy v$notice"
  ROLLBACK_VERSION_ID=$TARGET_VERSION node ci/check-production-secrets.mjs --rollback-version >&2 ||
    stop "the target lacks a required secret"
  if [[ " $before " == *" $TARGET_VERSION@"* ]]; then
    node bin/smoke.mjs "$site" --allow-indexable --version-override "$web=\"$TARGET_VERSION\"" >&2 ||
      stop "the target is not healthy"
  else
    echo "The target serves no traffic, so its health is only known after the switch" >&2
  fi
  [ "${SWITCH:-no}" = yes ] || { echo "OK to switch. Serving now: $before"; exit 0; }
  npx --no-install wrangler rollback "$TARGET_VERSION" --name "$web" --yes ||
    echo "wrangler reported an error, reading what serves" >&2
  [ "$(serving)" = "$TARGET_VERSION@100" ] || stop "the target does not serve all traffic. Run the block again"
  node bin/smoke.mjs "$site" --allow-indexable --expected-version-id "$TARGET_VERSION" >&2 ||
    stop "the target serves all traffic and is not healthy. Choose another version that records nothing"
  echo "one healthy version serves all traffic and records nothing"
)
```

Every `STOP` before the switch changes nothing. The secrets check reads names
only. A version keeps the values it was made with, so never go back to one from
before a secret was replaced because it leaked. If no version passes, stop and ask
Release Reviewer and Privacy & Legal. Do not choose a version that records to end
the split.

Recording has now stopped. The last split counts as a web rollback, so a later
restart needs [the whole notice order](operations/03_release.md#before-rolling-out-sign-in-dates)
from its step 1. The next deploy can start from this version.

#### After a deploy fails on its own

`scripts/deploy.sh` moves traffic back without waiting for step 1 or 2.
Finish step 1 before merging a release that adds or removes the sign-in date
write, except in [that one case](operations/03_release.md#if-the-notice-cannot-be-finished-in-time),
where a failed deploy or read-back means stop. If the merge removes the write and a start exists, finish step 2 first
too. The 5% stage already serves the older code.

| Where it failed | What serves | What to do |
| --- | --- | --- |
| Migration plan, apply or verify | The previous web and Jobs versions. No traffic moved. Migration 1060 may already be applied | Nothing to record. Fix forward |
| A check at 5%, 50% or 100% | The script asks for the previous web version. Tail and Jobs are not deployed | Confirm the live version. If it or the failed version is older code, confirm step 1 and do step 2 now |
| Tail, after web reached 100% | The new web version and the previous Jobs version. Web is not rolled back | If the new web version records sign-ins, there is nothing to record. If not, confirm step 2. Keep cleanup off until the new Jobs version is active |
| Before any traffic moved, with a `Sign-in dates:` line | The same versions as before. Nothing was migrated or uploaded, unless web changed during the run | Follow the guide that the line names. Do not move traffic just to get past it |
| Before Jobs, with a `Jobs handover:` line | The same Jobs version as before. If web reached 100%, the new web version | [Account for the earlier passes](operations/03_release.md#account-for-every-earlier-daily-pass), then start again. Never deploy Jobs another way |
| During or after the Jobs deploy | Unknown. The corrected Jobs version may serve | Read `wrangler deployments status` for Jobs now. If 00:00 UTC has passed, [check that pass at once](operations/03_release.md#account-for-every-earlier-daily-pass) |
| Another person moved web during the run | Their version. The script stops and leaves it | Confirm the live version, then fix forward |
| Cancelled, timed out, or the automatic rollback failed | Unknown. Traffic may be split | If traffic is split, [end that first](#end-split-or-unknown-web-traffic). Read `wrangler deployments status` for web and Jobs. If any older web version serves or may have served, confirm step 1 and do step 2 now |

**A failed deploy does not restart recording by itself.** Its automatic rollback
restores the version that served before. If that version records and the new one
does not, the rollback would restart recording, so the deploy refuses that pair.
The [documented emergency](operations/03_release.md#if-the-notice-cannot-be-finished-in-time)
is the other case. There web first goes back to a version that records nothing, so
the automatic rollback ends there too. If the failed deploy was the one
that restarts recording, finish step 5 again in full, with a new clearance,
before you merge, re-run or dispatch.

One case is left. If someone switches web by hand while a deploy runs, and the
script then cannot read what serves, it restores the version it replaced. That
ends an outage, but the version may record. So stop the running deploy before any
switch by hand. If recording did restart, tell Release Reviewer and Privacy &
Legal at once and do not seed.

These steps are rehearsed with local databases and a stubbed
`scripts/deploy.sh`. How Cloudflare applies the variable, splits and restores
traffic, starts and limits the cron, pools database connections and expires
cached notices, and the operator's access to the hosted database, are not
tested yet.

### The shared bot token

Staging and production web use one Discord application (the same
`DISCORD_CLIENT_ID`), so the web bot token carries production Discord
authority: it can DM production members as the production bot. It never goes
on `two-web-jobs`. Keep `DISCORD_BOT_TOKEN` unset on the staging jobs Worker
until a staging-only alert bot exists, a separate Discord application that is
in the staging guild only and has no production guild access. Creating that
bot is a prerequisite for staging flag-on. Its token then goes on
`two-web-jobs` only, and resetting it touches nothing else.

`two-web-jobs-production` holds the production web token, because it is
production runtime already authorized for production credentials
([production-jobs-handoff.md](./production-jobs-handoff.md)). This runbook
never resets the shared web token and does not authorize a reset. A reset
invalidates the serving token at once, so it is a production credential
rotation owned by
[runbook.md, Secret rotation pointer](./runbook.md#secret-rotation-pointer-procedure-only).
Before any reset, that rotation needs a verified protected path that can
install the replacement on the serving production web configuration as it is
then, including any enabled catalog cutover. Record
`two-web-jobs-production` as an extra holder that needs the new value.

### Set, rotate and read back

Read each value from a restricted custodian file (mode `0600`, never in the
checkout) through stdin, so it never reaches argv or shell history. Wrangler
can write request bodies to its debug log file, so every secret write
forces sanitized logs and no log file:

```sh
export WRANGLER_LOG_SANITIZE=true WRANGLER_WRITE_LOGS=false
unset WRANGLER_LOG
# --env="" pins the staging top level (two-web-jobs) even when CLOUDFLARE_ENV is set.
# Only the staging-only alert bot's token, never the web token:
npx wrangler secret put DISCORD_BOT_TOKEN --config wrangler.jobs.jsonc --env="" < "$alert_bot_token_file"
npx wrangler secret put GDA_API_URL --config wrangler.jobs.jsonc --env="" < "$gda_url_file"
npx wrangler secret put GDA_API_KEY --config wrangler.jobs.jsonc --env="" < "$gda_key_file"
npx wrangler secret list --config wrangler.jobs.jsonc --env="" --format json | jq -r '.[].name'
```

`secret put` creates a new Worker version at once; no deploy is needed. The
names-only readback proves a binding exists, not which value it holds.

GDA key rotation: the key is read by the jobs Worker and the Kit web Worker of
the same environment. Issue the new key while the old one stays valid, and
put it on both Workers. Production Kit takes it only through the protected
production procedure in
[runbook.md](./runbook.md#secret-rotation-pointer-procedure-only), never a
direct `secret put`. Production Jobs persists sampled logs. Use the
[Workers Logs readback](./production-jobs-handoff.md#workers-logs-readback)
for handler outcomes and GDA's per-key records to identify the key. Revoke
the old key only when GDA's records show requests from each Worker on the
new key and no requests on the old key since both writes. If GDA cannot
attribute requests to a key, leave the old key valid and hand the revocation
to the GDA custodian. After
revocation, GDA's records must show each Worker still making requests on the
new key.

### Turn delivery off

Set `ACCOUNT_PRICE_ALERTS_ENABLED` (or `GDA_ENABLED`) to exactly `"false"` in
`wrangler.jobs.jsonc` and deploy. Do not just remove the var: `keep_vars`
retains the deployed value. Confirm the value on the active version in the
Cloudflare dashboard (the Worker's Settings, Variables and Secrets). To stop new alert passes without a deploy, delete
the jobs copy of the token. The new version serves later invocations; a pass
already running keeps the token it read and may send DMs for up to its
10-minute budget:
`npx wrangler secret delete DISCORD_BOT_TOKEN --config wrangler.jobs.jsonc --env=""`.

## Readiness (jobs has no fetch handler)

- `npx wrangler deployments status --name two-web-jobs --json` names the
  active version; `npx wrangler queues consumer list <queue>` shows exactly
  one consumer (`worker:two-web-jobs`) per staging queue.
- Staging `GET /up` still answers 200 with the queue ledger envelope
  (`healthy`/`degraded`, never sunk by a queue-only read).
- Jobs `queue.failing` traces page through `two-web-next-alerts`
  (`APP_SCRIPT_NAMES` includes `two-web-jobs`).
- Synthetic: the staging-only internal-action drill
  (`bin/internal-action-drill.mjs`, throwaway channel/identity) and the alert
  probe; both refuse production targets.

## Coordinated hold (required before any handoff mutation)

The handoff needs a bounded exclusive hold across three lanes that no single
workflow serializes: the staging deploy lane (the nightly `release-nightly`
concurrency group in `.github/workflows/release.yml`, which runs
`scripts/deploy.sh staging` and its migrations), the production migration lane
(`production-db-migrate` concurrency group in
`.github/workflows/db-migrate.yml`), and
the Operator queue/cron mutations below. One quiet Actions page or one
concurrency group never proves the other two are idle.

Establish the hold before provisioning any missing BOT secret: the deploy
workflow fires on every green main CI (`workflow_run` on `ci`), and once
`node ci/check-jobs-secrets.mjs` sees the three BOT names it detaches the web
consumers and attaches `two-web-jobs` itself with no pause-delivery step. Treat
secret provisioning as a covered handoff mutation, not a pre-step outside the
hold.

- Make the hold enforceable for the window, not just acknowledged: disable
  both automatic lanes before the first mutation —
  `gh workflow disable release.yml` and `gh workflow disable db-migrate.yml` — then
  re-enable both when the handoff is done or aborted —
  `gh workflow enable release.yml` and `gh workflow enable db-migrate.yml` — unless the
  handoff rolled back, in which case leave both disabled per Rollback
  until the cause is fixed. After re-enabling, verify
  `gh workflow list --all` shows both `Release` and `db-migrate` as active:
  a workflow left disabled silently drops later `workflow_run` events.
  An acknowledgement on the card thread alone does not stop the lane. (There
  is no approval gate to leave pending: the `staging` environment has no
  required reviewers, so only the disable commands freeze anything.)
  The staging migration hold (`vars.STAGING_MIGRATION_HOLD`, exactly `false`
  to release) is independent of this lane disable: it holds staging
  migrations and the whole staging deploy even while both workflows are
  enabled, and the handoff does not change it.
- Open the deploy, db-migrate and ci Actions pages (the `ci.yml` workflow for
  the exact main SHA counts: a still-running ci run on main triggers a deploy
  when it ends and shows on neither of the other two pages) and confirm no run
  is in flight on any of them before the first mutation, and re-confirm with
  the exact-SHA gate (`node ci/staging-deploy-gate.mjs`) before each Cloudflare
  mutation.
- The gate script is Actions-only by default: outside Actions
  `process.env.GITHUB_EVENT_PATH` is undefined and it exits 1 with a TypeError.
  Run it by hand from a main checkout at the gate SHA with:
  `printf '{"repository":{"full_name":"TogetherWeOwn/two-web-next"}}' >
  /tmp/staging-gate-event.json` then `GITHUB_EVENT_NAME=workflow_dispatch
  GITHUB_EVENT_PATH=/tmp/staging-gate-event.json
  GITHUB_REPOSITORY=TogetherWeOwn/two-web-next GITHUB_REF=refs/heads/main
  GITHUB_SHA=$(git rev-parse HEAD) GITHUB_TOKEN=$(gh auth token) node
  ci/staging-deploy-gate.mjs`. The checkout SHA must equal `GITHUB_SHA`.
- Record the hold on the handoff card thread with named owner
  acknowledgements, a start time and an expiry (at most 2h; release explicitly
  when done). An expired hold is not a hold: re-acknowledge before continuing.
- While the hold is active, any new deploy or migration run aborts the handoff:
  stop, re-record the rollback pointers and the backlog, and re-enter under a
  fresh hold.
- Source changes to this runbook or the pinned configs need ordinary
  exact-head CI and an independent review before they count as the packet.

## Handoff sequence (authorized Operator, serialized)

Run under the coordinated hold above with no deploy in flight. Re-verify
exact-SHA CI (`node ci/staging-deploy-gate.mjs`) before each Cloudflare
mutation. Detach before attach so two consumers never exist.

```bash
# 0. Record the rollback pointers and the backlog (read-only).
npx --no-install wrangler deployments status --name two-web-next --json
npx --no-install wrangler deployments status --name two-web-jobs --json
npx --no-install wrangler queues consumer list two-sync-event
npx --no-install wrangler queues consumer list two-internal-action
npx --no-install wrangler queues info two-sync-event
npx --no-install wrangler queues info two-internal-action
curl -fsS https://next.togetherweown.com/up

# 1. Pause delivery (reversible; producers keep enqueueing, backlog retained).
npx --no-install wrangler queues pause-delivery two-sync-event
npx --no-install wrangler queues pause-delivery two-internal-action

# 2. Detach: build and deploy the Kit staging Worker without consumers or
# crons, then remove its existing consumers explicitly. The deploy alone does
# NOT detach: Wrangler only adds or updates the consumers listed in the config
# and never deletes one that was dropped from it, so without the removes the
# next step collides with the still-attached worker:two-web-next consumer.
# Run these from the exact-SHA checkout whose full CI passed.
npm ci --prefix web --include=dev --no-audit --no-fund
npm run build --prefix web
npx wrangler deploy --config web/wrangler.staging.jsonc --tag "$DEPLOY_SHA" \
  --var "KIT_ROUTE_ARCHIVE:false" --var "KIT_ROUTE_STATIC:false" --var "KIT_ROUTE_EVENTS:false" \
  --var "KIT_ROUTE_HOME:false" --var "KIT_ROUTE_JOIN:false"
for q in two-sync-event two-internal-action; do
  # Capture before grepping: a failed list piped into grep reads as "no
  # consumer" without pipefail, and the attach then collides with the
  # still-attached web consumer. A failed list fails the run instead.
  out=$(npx --no-install wrangler queues consumer list "$q") || exit 1
  if printf '%s' "$out" | grep -q "two-web-next"; then
    npx --no-install wrangler queues consumer remove "$q" two-web-next
  else
    echo "no two-web-next consumer on $q"
  fi
done
npx --no-install wrangler queues consumer list two-sync-event
npx --no-install wrangler queues consumer list two-internal-action
# Both lists are empty; messages accumulate, none are lost.

# 3. Attach: deploy the jobs Worker with consumers and both crons.
npx wrangler deploy --config wrangler.jobs.jsonc --tag "$DEPLOY_SHA"
npx --no-install wrangler queues consumer list two-sync-event
npx --no-install wrangler queues consumer list two-internal-action
# Each list shows exactly worker:two-web-jobs, once.

# 4. Resume the existing transport and reconcile.
npx --no-install wrangler queues resume-delivery two-sync-event
npx --no-install wrangler queues resume-delivery two-internal-action
curl -fsS https://next.togetherweown.com/up
```

Backlog is reconciled, never purged: queue names are unchanged so transport
messages survive the redeploys; the Postgres ledger plus the single-flight
advisory lock serialize the cron passes; tracked sends with the unique lock
and immutable idempotency keys keep bot side effects from duplicating. Do not
purge, delete/recreate queues, age-delete ledger rows or clear unique locks
as a shortcut. Never `wrangler queues purge` here.

## Rollback (restores ownership once)

Where migration 1060 is applied, finish steps 1 and 2 of
[Roll back past the sign-in dates](#roll-back-past-the-sign-in-dates) first.
This rollback gives the daily prune cron back to web, so
`ACCOUNT_GAME_RETENTION_ENABLED` must be exactly `"false"` on both Workers. Pre-handoff
code deletes without checking dates, and its web version must still
serve Privacy Policy v16. If it does not, stop and fix forward.

The block below checks both targets before it changes anything, and the web
Worker again before it moves the queues and the crons. First
[prove](#roll-back-past-the-sign-in-dates) `PRE_HANDOFF_SHA` as in step 3, once
for `two-web-next` with `GOOD_WEB_VERSION` into `WEB_PROOF` and, unless
`FIRST_INSTALL=1`, once for `two-web-jobs` with `GOOD_JOBS_VERSION` into
`JOBS_PROOF`. Versions from before this setting existed do not hold `"false"` and
are refused. So is every web build today, because none has a queue or daily
handler. Then leave the queues and crons on `two-web-jobs` and fix forward. If the
handoff stopped halfway, keep delivery paused and finish steps 3 and 4 of the
[handoff sequence](#handoff-sequence-authorized-operator-serialized) with a
corrected version before 00:00 UTC, when the daily pass runs. If only web is bad,
use the [web rollback](runbook.md#worker-rollback). It leaves Jobs alone.
Afterwards run the step 1 read-back on both Workers and confirm the next daily
pass.

`wrangler rollback` only changes which Worker version is active. Queue
consumers are queue-side attachments and cron schedules are trigger settings
applied outside versions, so rolling back both Workers alone leaves
`two-web-jobs` still owning both consumers and both crons. Move them back
explicitly after the version rollbacks (same pre-handoff settings the web
Worker ran with: `max_retries` 10, batch 10, timeout 5). `db-migrate.yml` was removed, so the
commands for it below fail. Production migrations now run in `deploy-production.yml` on every
merge to `main`, so hold all merges too. First freeze the deploy lane
and the migrate lane until the cause is fixed: run `gh workflow disable release.yml`
and `gh workflow disable db-migrate.yml` before anything else, then list every
non-terminal `Release` and `ci` run on main. Address both workflows by file name,
scope to main, and filter out only `completed`
(`gh run list --workflow release.yml --branch main --json databaseId,status,headBranch --jq '.[]
| select(.status != "completed" and .headBranch == "main")'`, `gh run list --workflow ci.yml --branch main --json databaseId,status,headBranch --jq '.[]
| select(.status != "completed" and .headBranch == "main")'`):
the plain workflow-name lookup stops resolving once the lane is disabled, an unscoped list would cancel other open PRs' `ci` runs, and
filtering on a single queued status misses the run the `release-nightly`
concurrency group holds as pending behind an executing deploy
(`cancel-in-progress: false`). Cancel every listed run except an in-progress deploy first — a pending run starts as soon as the executing deploy finishes and would pass the secrets gate and re-attach `two-web-jobs` — then let the in-progress deploy finish rather than cancelling it mid-mutation,
cancel the remainder with `gh run cancel <run-id>`. Re-list both workflows and confirm only `completed` runs remain, and only then start the wrangler
commands below. The step-0 record stays immutable:
never overwrite the pre-handoff version pointers; if a deploy completed in the
meantime, log its new live version IDs under separate incident names, re-read
`wrangler queues consumer list` for both queues and the live schedules, and apply
the moves below against the original pre-handoff pointers. Disabling stops
future triggers; the hold treats existing runs as surviving the disable, so the rollback
carries the same in-flight check.
Re-enable both (`gh workflow enable release.yml` and `gh workflow enable db-migrate.yml`)
explicitly after the cause is fixed and the revert or fix is on main, then
verify `gh workflow list --all` shows both `Release` and `db-migrate` as active:
a lane left disabled silently drops later `workflow_run` events. `db-migrate`
is the production migration path, so a rolled-back handoff must not strand it
disabled. `db-migrate` serves only the `production` target, and production is live (the apex serves `two-web-next-production`
since 2026-10-10; cutover closed 2026-10-12 — see docs/runbook.md), so the
freeze covers production: while `db-migrate` is disabled no
hand-dispatch production migration can run. Coordinate the window explicitly:
announce owner, start time and expiry on the handoff card, confirm no
production `db-migrate` run is queued or in progress on the Actions page before
disabling, and re-enable both lanes promptly per above once the cause is fixed.
This coordination is an announcement plus a read-only check — not a new approval gate:
the existing disable/enable exclusion stays the mechanism, and no runtime
or config authority changes. A revert of
the consumer/cron move on main is not a freeze — a revert is a push to main, so
it fires the deploy workflow — and is merged only after the manual rollback
below is complete: main still carries the moved consumers/crons and the three
BOT secrets now exist, so the next push to main would pass the secrets gate,
re-detach the web consumers and re-attach `two-web-jobs`, silently reversing
the rollback.

```bash
(
  set -euo pipefail
  # REMOTE MUTATION: run only after the incident's rollback decision.
  # Enclosing fail-fast boundary: any failure stops the rollback before later
  # mutations. Preflight validates pointers, commit, configs and live ownership
  # before the first remote mutation; mutations then run in safe order
  # (pause, versions, consumers, triggers, verify). Delivery resume is a
  # separate block below so the hold and readiness gates are re-confirmed first.

  # --- Preflight: version pointers and pre-handoff commit (no mutations) ---
  # The step-0 record stays immutable: read the pre-handoff pointers from it,
  # never overwrite them. If a deploy completed in the meantime, log its new
  # live version IDs under separate incident names (see prose above) and apply
  # the moves below against the original pre-handoff pointers.
  : "${GOOD_WEB_VERSION:?pre-handoff web Worker version ID from step-0}"
  : "${PRE_HANDOFF_SHA:?pre-handoff main commit SHA from step-0}"
  # FIRST_INSTALL=1 when two-web-jobs has no prior application version (inert
  # draft only): the jobs version rollback is skipped. Otherwise the jobs
  # pointer is required. The rollback never defaults to the previous version.
  if [ "${FIRST_INSTALL:-0}" = "1" ]; then
    if [ -n "${GOOD_JOBS_VERSION:-}" ]; then
      echo "FIRST_INSTALL=1 but GOOD_JOBS_VERSION is set" >&2
      exit 1
    fi
  else
    : "${GOOD_JOBS_VERSION:?pre-handoff jobs Worker version ID from step-0 (or FIRST_INSTALL=1)}"
  fi
  # Version IDs are lowercase UUIDs (what wrangler rollback takes and what /up
  # revision.version_id reports). A malformed pointer fails here, before any
  # mutation, instead of rolling back to the wrong version.
  for v in "$GOOD_WEB_VERSION" ${GOOD_JOBS_VERSION:-}; do
    if ! printf '%s' "$v" | grep -Eq '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'; then
      echo "bad Worker version ID (not a lowercase UUID): $v" >&2
      exit 1
    fi
  done
  if ! printf '%s' "$PRE_HANDOFF_SHA" | grep -Eq '^[0-9a-f]{40}$'; then
    echo "bad PRE_HANDOFF_SHA (not 40-hex): $PRE_HANDOFF_SHA" >&2
    exit 1
  fi
  # Delivery must be active before this rollback pauses it. Set
  # DELIVERY_WAS_ACTIVE=1 only after confirming via the Queues REST API
  # (GET /accounts/:acct/queues shows settings.delivery_paused false for both
  # queues — wrangler queues info prints no delivery state). Any other value,
  # including 0 or unset, fails here: if either queue is paused, stop and
  # investigate instead of adopting an unowned pause — this rollback resumes
  # only pauses it owns (markers below), never another run's pause. The pause
  # loop re-reads live delivery state before each pause, so this assertion and
  # that read must agree.
  if [ "${DELIVERY_WAS_ACTIVE:-}" != "1" ]; then
    echo "DELIVERY_WAS_ACTIVE must be 1 (Queues API showed delivery active for both queues)" >&2
    exit 1
  fi
  # A verified marker from an earlier run must never gate this run's resume:
  # clear it before any pause. The resume block consumes it after resuming.
  rm -f ./.rollback-verified
  # Cloudflare API credentials are needed for the live delivery reads below
  # (and the schedule readback later): fail here, before any mutation, when
  # they are absent. Tokens come from the environment, never argv.
  : "${CF_ACCOUNT_ID:?staging account id}"
  : "${CLOUDFLARE_API_TOKEN:?injected, never on argv}"

  # --- Preflight: proven targets (reads, no mutations) ---
  # Either version can own the daily prune cron during this rollback.
  node ci/expiry-proof.mjs check two-web-next "$GOOD_WEB_VERSION" "$PRE_HANDOFF_SHA" "${WEB_PROOF:?}"
  if [ "${FIRST_INSTALL:-0}" != "1" ]; then
    node ci/expiry-proof.mjs check two-web-jobs "$GOOD_JOBS_VERSION" "$PRE_HANDOFF_SHA" "${JOBS_PROOF:?}"
  fi

  # --- Preflight: rollback configs (local writes, no Cloudflare mutations) ---
  # $PRE_HANDOFF_SHA is the pre-handoff main commit: the commit SHA the
  # pre-handoff Versions are tagged with (step-0 record, bin/revision-check.mjs).
  # The rollback configs are written inside the checkout, not /tmp: wrangler
  # resolves the web config's assets.directory (./public) relative to the config
  # file, so /tmp/rollback-wrangler.jsonc aborts with "assets.directory ...
  # does not exist: /tmp/public" before any API call. --env "" silences the
  # multi-environment warning for the top-level staging config.
  git show "$PRE_HANDOFF_SHA:wrangler.jsonc" > ./rollback-wrangler.jsonc
  git show "$PRE_HANDOFF_SHA:wrangler.jobs.jsonc" > ./rollback-wrangler.jobs.jsonc

  # Verify the pre-handoff configs before mutating (fails closed when either is
  # unexpected): the web config restores both crons and both consumers, the
  # jobs config owns none. This runs before the version rollbacks so a wrong
  # $PRE_HANDOFF_SHA fails before any Cloudflare mutation.
  node --input-type=module -e "import { readFileSync } from 'node:fs'; import { readWranglerConfig } from './ci/wrangler-config.mjs'; const web = readWranglerConfig(readFileSync('./rollback-wrangler.jsonc', 'utf8')); const jobs = readWranglerConfig(readFileSync('./rollback-wrangler.jobs.jsonc', 'utf8')); const webCrons = (web.triggers?.crons ?? []).slice().sort(); const wantCrons = ['*/10 * * * *', '0 0 * * *'].sort(); if (JSON.stringify(webCrons) !== JSON.stringify(wantCrons)) { console.error('rollback web config crons mismatch: ' + JSON.stringify(webCrons)); process.exit(1); } if ((jobs.triggers?.crons ?? []).length !== 0) { console.error('rollback jobs config still owns crons'); process.exit(1); } const webQueues = (web.queues?.consumers ?? []).map((c) => c.queue).sort(); const wantQueues = ['two-internal-action', 'two-sync-event']; if (JSON.stringify(webQueues) !== JSON.stringify(wantQueues)) { console.error('rollback web config consumers mismatch: ' + JSON.stringify(webQueues)); process.exit(1); } if ((jobs.queues?.consumers ?? []).length !== 0) { console.error('rollback jobs config still owns consumers'); process.exit(1); } console.log('rollback preflight ok: web restores both crons and both consumers, jobs owns none');"

  # --- Preflight: live consumer ownership (reads, no mutations) ---
  # Read live attachments before mutating. A failed list fails the run instead
  # of reading as empty; an unexpected consumer (neither two-web-next nor
  # two-web-jobs) fails instead of being blindly touched. Uses --json for exact
  # script-name matching: table grep would match two-web-jobs-preview as
  # two-web-jobs.
  for q in two-sync-event two-internal-action; do
    out=$(npx --no-install wrangler queues consumer list "$q" --json) || exit 1
    CONSUMERS_JSON="$out" QUEUE="$q" node -e '
      const d = JSON.parse(process.env.CONSUMERS_JSON);
      if (!Array.isArray(d)) { console.error(process.env.QUEUE + ": consumer list is not an array"); process.exit(1); }
      for (const c of d) {
        const script = c.script ?? c.script_name ?? null;
        if (script === "two-web-next" || script === "two-web-jobs") continue;
        console.error(process.env.QUEUE + ": unexpected consumer " + JSON.stringify(script ?? c));
        process.exit(1);
      }
      console.log(process.env.QUEUE + ": live consumers ok (" + d.length + ")");
    '
  done

  # --- Pause delivery (owned pauses only; producers keep enqueueing) ---
  # Each pause this rollback makes is recorded in a marker file
  # (./.rollback-paused-<queue>). The resume block below resumes only marked
  # queues; a queue paused by another run has no marker and is left untouched.
  # Re-entry is state-aware: live delivery is read via the Queues REST API
  # before each pause (wrangler queues info prints no delivery state, so the
  # API's settings.delivery_paused is the exact read). A marked queue that is
  # still paused is this rollback's own pause (skip); a marked queue that is
  # live-active holds a stale marker from an already-resumed incident (clear it
  # and pause fresh); an unmarked queue that is live-paused belongs to another
  # run (fail, never adopt). A failed or unknown delivery read fails the run.
  # Never purge, delete/recreate queues, age-delete ledger rows or clear
  # unique locks.
  for q in two-sync-event two-internal-action; do
    delivery=$(CF_TOKEN="$CLOUDFLARE_API_TOKEN" CF_ACCT="$CF_ACCOUNT_ID" QUEUE="$q" node -e '
      (async () => {
        const r = await fetch("https://api.cloudflare.com/client/v4/accounts/" + process.env.CF_ACCT + "/queues", {
          headers: { authorization: "Bearer " + process.env.CF_TOKEN },
        });
        const d = await r.json();
        if (!d.success) { console.error(JSON.stringify(d.errors)); process.exit(1); }
        const found = (d.result ?? []).filter((x) => x.queue_name === process.env.QUEUE);
        if (found.length !== 1) { console.error(process.env.QUEUE + ": expected exactly one queue, got " + found.length); process.exit(1); }
        const paused = found[0].settings?.delivery_paused;
        if (paused === true) console.log("paused");
        else if (paused === false) console.log("active");
        else { console.error(process.env.QUEUE + ": unknown delivery state " + JSON.stringify(paused)); process.exit(1); }
      })();
    ') || exit 1
    if [ -f "./.rollback-paused-$q" ]; then
      if [ "$delivery" = "paused" ]; then
        echo "already paused by this rollback on $q, skipping"
        continue
      fi
      echo "stale pause marker on $q (delivery is live-active); clearing and re-pausing"
      rm -f "./.rollback-paused-$q"
    elif [ "$delivery" = "paused" ]; then
      echo "$q: delivery already paused by another run; refusing to adopt" >&2
      exit 1
    fi
    npx --no-install wrangler queues pause-delivery "$q"
    touch "./.rollback-paused-$q"
  done

  # --- Mutations in safe order ---
  if [ "${FIRST_INSTALL:-0}" != "1" ]; then
    npx --no-install wrangler rollback "$GOOD_JOBS_VERSION" --name two-web-jobs -y
  else
    echo "FIRST_INSTALL=1: skipping jobs version rollback (no prior jobs version)"
  fi
  npx --no-install wrangler rollback "$GOOD_WEB_VERSION" --name two-web-next -y

  # The proven web version must be the one that serves before it owns anything.
  node ci/expiry-proof.mjs serving two-web-next "$GOOD_WEB_VERSION" "$PRE_HANDOFF_SHA" "$WEB_PROOF"

  # Move consumers back state-aware: read live metadata first, fail on failed
  # reads or unexpected consumers, skip already-completed web-only queues, and
  # never blindly add or remove an owner. A queue with both owners converges by
  # removing jobs; a queue with neither converges by adding web.
  for q in two-sync-event two-internal-action; do
    out=$(npx --no-install wrangler queues consumer list "$q" --json) || exit 1
    state=$(CONSUMERS_JSON="$out" QUEUE="$q" node -e '
      const d = JSON.parse(process.env.CONSUMERS_JSON);
      if (!Array.isArray(d)) { console.error(process.env.QUEUE + ": consumer list is not an array"); process.exit(1); }
      let has_web = false;
      let has_jobs = false;
      for (const c of d) {
        const script = c.script ?? c.script_name ?? null;
        if (script === "two-web-next") has_web = true;
        else if (script === "two-web-jobs") has_jobs = true;
        else { console.error(process.env.QUEUE + ": unexpected consumer " + JSON.stringify(script ?? c)); process.exit(1); }
      }
      console.log(has_web && has_jobs ? "both" : has_web ? "web-only" : has_jobs ? "jobs-only" : "neither");
    ') || exit 1
    case "$state" in
      web-only)
        echo "already web-only on $q, skipping"
        ;;
      jobs-only|neither|both)
        if [ "$state" = "jobs-only" ] || [ "$state" = "both" ]; then
          npx --no-install wrangler queues consumer remove "$q" two-web-jobs
        fi
        if [ "$state" = "jobs-only" ] || [ "$state" = "neither" ]; then
          npx --no-install wrangler queues consumer add "$q" two-web-next --message-retries 10 --batch-size 10 --batch-timeout 5
        fi
        ;;
      *)
        echo "$q: unexpected consumer state $state" >&2
        exit 1
        ;;
    esac
  done

  # Move both crons back: the pre-handoff wrangler.jsonc (validated above)
  # still lists both schedules; apply its triggers, then clear the jobs
  # Worker's schedules by applying its produce-only config from the same
  # commit.
  node ci/expiry-proof.mjs serving two-web-next "$GOOD_WEB_VERSION" "$PRE_HANDOFF_SHA" "$WEB_PROOF"
  npx --no-install wrangler triggers deploy --config ./rollback-wrangler.jsonc --env ""
  npx --no-install wrangler triggers deploy --config ./rollback-wrangler.jobs.jsonc --env ""

  # Read back the live schedules just applied (fails closed when Cloudflare
  # disagrees with the pre-handoff configs). The local check above cannot show
  # what the Workers now hold, so GET each staging script's schedules like
  # docs/runbook.md does for production (token from the environment, never argv).
  (
    set -euo pipefail
    : "${CF_ACCOUNT_ID:?staging account id}"
    : "${CLOUDFLARE_API_TOKEN:?injected, never on argv}"
    CF_TOKEN="$CLOUDFLARE_API_TOKEN" CF_ACCT="$CF_ACCOUNT_ID" node -e '
      const token = process.env.CF_TOKEN;
      const acct = process.env.CF_ACCT;
      (async () => {
        const expected = { "two-web-next": ["*/10 * * * *", "0 0 * * *"], "two-web-jobs": [] };
        for (const [script, crons] of Object.entries(expected)) {
          const r = await fetch("https://api.cloudflare.com/client/v4/accounts/" + acct + "/workers/scripts/" + script + "/schedules", {
            headers: { authorization: "Bearer " + token },
          });
          const d = await r.json();
          if (!d.success) { console.error(JSON.stringify(d.errors)); process.exit(1); }
          const live = (d.result?.schedules ?? []).map((s) => s.cron).sort();
          if (JSON.stringify(live) !== JSON.stringify([...crons].sort())) {
            console.error(script + " schedules mismatch: " + JSON.stringify(live));
            process.exit(1);
          }
        }
        console.log("live schedules ok: web owns both crons, jobs owns none");
      })();
    '
  )
  rm -f ./rollback-wrangler.jsonc ./rollback-wrangler.jobs.jsonc

  # Verify: exactly one consumer again (worker:two-web-next, once per queue).
  # Re-read live state and fail unless converged: a remove/add that exited 0
  # but did not take effect must not be marked verified.
  for q in two-sync-event two-internal-action; do
    out=$(npx --no-install wrangler queues consumer list "$q" --json) || exit 1
    CONSUMERS_JSON="$out" QUEUE="$q" node -e '
      const d = JSON.parse(process.env.CONSUMERS_JSON);
      if (!Array.isArray(d)) { console.error(process.env.QUEUE + ": consumer list is not an array"); process.exit(1); }
      const s = d.map((c) => c.script ?? c.script_name ?? null);
      if (s.length !== 1 || s[0] !== "two-web-next") {
        console.error(process.env.QUEUE + ": expected exactly worker:two-web-next, got " + JSON.stringify(s));
        process.exit(1);
      }
    ' || exit 1
  done
  npx --no-install wrangler deployments status --name two-web-next --json
  npx --no-install wrangler deployments status --name two-web-jobs --json
  curl -fsS https://next.togetherweown.com/up
  # Resume delivery only if paused. Owned pauses resume in the separate block
  # below, after the hold and readiness gates are re-confirmed.
  touch ./.rollback-verified
)
```

A Worker rollback does not undo schema, data, Discord side effects or queue
messages. Keep required bindings in place; never delete a queue to roll back.

Delivery resume is owned and gated: the main block above reads live delivery
state via the Queues API before each pause, pauses only queues that are
live-active and unmarked, and records each pause it makes in a marker file
(`./.rollback-paused-<queue>`); the block below resumes only marked queues. A
queue paused by another run — for example an aborted handoff whose own markers
live outside this rollback — has no marker here and fails the pause loop
instead of being adopted: adopting it would resume delivery the owning run may
still need paused. A marker whose queue reads live-active is stale (delivery
was resumed since, by hand or from another checkout): the loop clears it and
pauses fresh. If a queue is paused with no marker, stop and investigate; resume
it only by an explicit Operator decision recorded on the card (confirm the
owning run is aborted, then resume that queue by hand and record why). The
verified marker (`./.rollback-verified`) is single-use: the main block clears
any earlier copy before pausing, writes it only after the consumer, schedule
and health readbacks pass, and the resume block consumes it after resuming, so
a stale copy can never authorize a later resume. Re-confirm the hold is active,
no deploy or migrate run appeared (re-run the `gh run list` checks above and
require only `completed`), and `/up` is healthy or degraded before resuming.
Never purge, delete/recreate queues, age-delete ledger rows or clear unique
locks.

```bash
(
  set -euo pipefail
  # REMOTE MUTATION: resume only owned pauses, after the gates above clear.
  if [ ! -f ./.rollback-verified ]; then
    echo "main rollback block did not verify; refusing to resume" >&2
    exit 1
  fi
  for q in two-sync-event two-internal-action; do
    if [ ! -f "./.rollback-paused-$q" ]; then
      echo "no owned pause on $q, leaving delivery untouched"
      continue
    fi
    npx --no-install wrangler queues resume-delivery "$q"
    rm -f "./.rollback-paused-$q"
  done
  # Consume this run's verification: a later rollback must verify again, and a
  # stale marker must never authorize its resume.
  rm -f ./.rollback-verified
)
```

### First install: no prior jobs application version

Right now `two-web-jobs` is only the inert bootstrap draft (zero crons, no
queue bindings) plus the existing staging `BOT_KEY_ID`; `BOT_ENDPOINT_URL` and
`BOT_SHARED_SECRET` are deliberately absent so the required-secrets gate stays
fail-closed. There is no good jobs application version yet, so
`$GOOD_JOBS_VERSION` does not exist and a version rollback of the jobs Worker
is not the rollback. If the handoff fails before the first jobs attach:

- Keep the web rollback pointers from the step-0 record: the known pre-handoff
  web pointers recorded 2026-10-12 were version
  `55c22e8e-b1d4-4137-867f-06bf3ceebae2` and deployment
  `5a8e6b90-ecaa-48e2-8026-14552066d8f1`, but always prefer the fresh step-0
  record over these copies. A Worker version rollback alone never restores the
  queue-side consumers or the trigger schedules; move both back explicitly with
  the same block as the standard rollback above (same `max_retries` 10,
  batch 10, timeout 5; triggers via the pre-handoff configs), but skip the `wrangler rollback "$GOOD_JOBS_VERSION" --name two-web-jobs` line by setting `FIRST_INSTALL=1`: there is no good jobs version to roll back to, and the command would default to the previous (bad or draft) version instead of failing.
  **Never pick steps out of that block.** Run all of it. Its web
  check still applies and stops before any change. It refuses every web build
  today, because none has a queue or daily handler. After a refusal leave both
  queues and both crons on `two-web-jobs` and fix forward.
- Partial detach/attach re-entry is state-aware: re-run the main rollback
  block, which reads live consumer metadata first (`consumer list --json`),
  fails on a failed list or an unexpected consumer, skips queues already back
  on the web Worker, and never blindly adds or removes an owner. A failed
  consumer list fails the run instead of reading as empty. Pauses are
  state-aware too: the loop reads live delivery state via the Queues API,
  refuses an unmarked live-paused queue, and clears a stale marker on a
  live-active queue before pausing fresh. Bounded delivery resume: the resume
  block runs `resume-delivery` only for queues this rollback paused (marker
  files `./.rollback-paused-<queue>`) after the verified marker gates it; a
  queue paused by another run has no marker and is left untouched. Never purge,
  delete/recreate queues, age-delete ledger rows or clear unique locks.
