# Production jobs handoff runbook: two-web-next-production → two-web-jobs-production

## Production handoff record

The handoff completed on 2026-12-04 at 16:41 UTC. The protected preflight and
attach runs qualified commit `f78ed552d81006be969ac59ea53dd950583841fd` and
deployed Jobs version `340b5d54-4207-4f1d-8b54-f34f438f6f15`.
See the [preflight](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47376508226),
[attach job](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47377852385/job/145197627443)
and [staging smoke](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47350813167).

On 2026-12-05, `node ci/check-production-triggers.mjs` found no drift. Jobs held
both cron schedules and was the sole consumer on each production queue, with
delivery active on both. The web Worker held no schedules. Production `/up`
returned healthy with zero pending and delayed jobs.

Workers Logs showed the last web reconciliation at 16:40 UTC and all 99 Jobs
reconciliations from 16:50 through 09:10 UTC the next day, plus the 00:00 UTC
prune. Each scheduled slot completed once with outcome `ok`. The Jobs log
window contained no queue invocations, so queue ownership and delivery state
were verified through Cloudflare's queue API. Use the
[steady-state release workflow](#steady-state-after-the-transfer) for future
Jobs version changes.

## Original transfer procedure

The one-time procedure below moved the production queue consumers and cron
schedules from the web Worker (`two-web-next-production`, `wrangler.jsonc`
`env.production`) to the jobs Worker (`two-web-jobs-production`,
`wrangler.jobs.jsonc` `env.production`). Same queue names, same bindings,
same payloads, same handlers (`handleQueue`/`handleScheduled` in
`src/jobs/worker.ts`); no Effect, no renames. `test/jobs-worker-config.test.ts`
and `test/probe-workflows.test.ts` pin the split: exactly one consumer per
production queue and one cron owner, and the automatic promotion lane never
attaches production jobs itself.

This is the staging-proven procedure ([jobs-handoff.md](./jobs-handoff.md):
pause, detach before attach, verify, resume; backlog reconciled, never
purged), adapted to the production constraints: versions upload/promote never
touch triggers, and neither `wrangler deploy --env production` nor `wrangler
triggers deploy --env production` may run against the web Worker — both
re-sync routes and custom domains, retry provisioning the already-attached
apex, and fail with Cloudflare 100117. Every trigger move below is either a
queue-side consumer command (which never touches domains) or the domain-safe
schedules API from [runbook.md](./runbook.md) ("Production trigger
reconciliation"), except the jobs Worker deploy itself, which carries no
routes or custom domains and so cannot re-trigger 100117. Never delete or
recreate the apex DNS record or the custom domain.

## What moves and what does not

- Moves: `consumers` for `two-web-next-production-sync-event` /
  `two-web-next-production-internal-action` and both crons (`*/10 * * * *`
  reconcile, `0 0 * * *` prune) to the jobs `env.production`.
- Stays: web producers (`SYNC_EVENT_QUEUE`, `INTERNAL_ACTION_QUEUE`) in the
  web `env.production`, the apex route, preview envs and their disjoint
  queues, staging ownership.
- The jobs `env.production` adds only `placement` (`mode: off`, following
  the web production cutover decision), `tail_consumers` (production pager),
  `version_metadata`, the production `APP_URL`, and the production
  `DISCORD_GUILD_ID` and `GDA_ENABLED: "false"` for price alerts; never
  staging guild settings and never secrets in source.

## Least-required secrets (Operator step, names only)

Provision on `two-web-jobs-production` with `wrangler secret put --config
wrangler.jobs.jsonc --env production`, never in a file, PR, log or argv value:

- `BOT_ENDPOINT_URL`, `BOT_KEY_ID`, `BOT_SHARED_SECRET` — required for
  delivery. A missing value fails every bot job terminally (`BotTerminalError`,
  `queue.failing` alert, never acked as success). Confirm present before the
  attach step: `node ci/check-jobs-secrets.mjs --env=production` must pass
  (names only, fail-closed) or the transfer stops.
- `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET` — required while `env.production`
  sets `IGDB_GAMES_ENABLED: "true"`. Without them the IGDB catalog sync throws
  every ten minutes and the Jobs Worker only logs a warning. The custodian puts
  the pair the production web Worker already holds, from stdin, with `npx
  wrangler secret put <NAME> --config wrangler.jobs.jsonc --env production`.
  The same check script requires them on the handoff and Jobs release paths.
- `QA_AUTH_TOKEN` — never provision on production: it is the staging
  probe token, and `qaEnabled()` requires the staging `APP_URL` anyway.

- `DISCORD_BOT_TOKEN`, `GDA_API_URL`, `GDA_API_KEY` — price alert delivery
  only, and only before the production flag-on. Absent, delivery stays off
  silently and the transfer is unaffected, so the secrets gate does not
  require them. `wrangler.jobs.jsonc` `env.production` already carries the
  public production `DISCORD_GUILD_ID` and `GDA_ENABLED: "false"`.
  - `DISCORD_BOT_TOKEN` is the token the production web Worker already holds.
    The custodian puts the same value from stdin with `npx wrangler secret put
    DISCORD_BOT_TOKEN --config wrangler.jobs.jsonc --env production`. This
    command targets only `two-web-jobs-production`. Never run a direct
    `secret put` against the production web Worker: its secret changes go
    through the protected production procedure in
    [runbook.md, Secret rotation pointer](./runbook.md#secret-rotation-pointer-procedure-only).
    This runbook never resets the token; see
    [jobs-handoff.md, The shared bot token](./jobs-handoff.md#the-shared-bot-token).
    Run every secret write with `WRANGLER_LOG_SANITIZE=true` and
    `WRANGLER_WRITE_LOGS=false`.
  - `GDA_API_URL` and `GDA_API_KEY` are the TWO web production (`gda_live_`)
    key and its origin, put the same way with `--env production`. Follow
    [Set, rotate and read back](./jobs-handoff.md#set-rotate-and-read-back)
    for rotation, and [Turn delivery off](./jobs-handoff.md#turn-delivery-off)
    with `--env production` to stop delivery. Production Jobs leaves automatic
    Workers Traces disabled. Discord member and DM channel IDs appear in URL
    paths, so query-string redaction alone cannot protect them in fetch spans.

Do not provision on jobs: `DISCORD_CLIENT_SECRET`, `SESSION_SECRET`,
`DISCORD_MODERATOR_ROLE_IDS`, `QUEUE_RECONCILE_*` (separate authorization).

Custody (names only, never values): the three BOT names come through the
existing production secret custodian path. Do not rotate or substitute a
credential to fill a gap, do not copy staging values, and do not provision
`QUEUE_RECONCILE_*` by inference.

## Readiness (jobs has no fetch handler)

- `npx wrangler deployments status --name two-web-jobs-production --json`
  names the active jobs version after the attach.
- `npx wrangler queues consumer list <production queue>` shows exactly one
  consumer (`worker:two-web-jobs-production`) per production queue.
- `node ci/check-production-triggers.mjs` exits 0: live schedules and
  consumers exactly match the reviewed configs. Any drift line is a partial
  success — stop and reconcile per [runbook.md](./runbook.md) before
  resuming delivery.
- Production `GET https://togetherweown.com/up` still answers 200 with the
  queue ledger envelope (`healthy`/`degraded`, never sunk by a queue-only
  read).
- Jobs `queue.failing` traces page through `two-web-next-alerts-production`
  (`APP_SCRIPT_NAMES` includes `two-web-jobs-production`, pinned by
  `test/tail-alerts.test.ts` and `ci/check-config-docs.mjs`).

### Workers Logs readback

Production Jobs persists invocation logs and console records at a 50%
head sampling rate. Look for `jobs.span` in Workers Logs for
`two-web-jobs-production` and verify the release SHA and Worker version.
Each sampled invocation adds up to one application span with a fixed
`queue` or `scheduled` trigger, duration, and `resolved` or `rejected`
handler outcome. A resolved queue handler can still retry individual
messages. The scheduled span measures the primary handler, while catalog
jobs registered separately with `waitUntil` keep their own diagnostics.

For the natural midnight UTC retention run, filter Workers Logs for
`jobs.prune.outcome` and `job = "model:prune"`. The record includes the release
fields and `duration_ms`. `completed` means work committed, `empty` means a
successful pass found nothing to prune, and `skipped` means another invocation
held the advisory lock. `capped` means a drain hit the batch cap.
`partial` means a failure followed or accompanied committed changes, including
batches committed outside the advisory-lock transaction. `failed` means a
failure with no confirmed committed changes. Failures take precedence over a
cap in both the outcome and the existing scheduled paging.

Use the next few scheduled ticks for readback. A tick can fall outside
the sample. Compare seven-day Jobs log ingestion before and after the
rollout, and check account billable usage against the shared 10 GB-month
storage allowance. With seven-day retention, steady ingestion contributes
roughly seven thirtieths of its monthly volume to GB-month.

## Coordinated hold (required before any transfer mutation)

The transfer needs a bounded exclusive hold. Versions upload/promote never
touch triggers, so an automatic promotion cannot disturb the consumer/cron
moves — but it changes the web version under test and confuses every
before/after receipt, and a queued promotion behind the transfer would
promote into an unverified topology. Freeze the lane for the window:

- Set the hold before the first mutation: `gh variable set
  PRODUCTION_HOLD_UNTIL --body "<YYYY-MM-DDTHH:MM:SSZ, at most 2h out>"`. The gate
  (`ci/production-deploy-gate.mjs`) refuses values more than 24h ahead and
  pauses automatic and manual promotion while the hold is in the future; the
  emergency rollback lane takes no hold variable and stays open.
- Confirm no `deploy-production` or `rollback-production` run is in flight (waiting, queued, or
  running) and no `db-migrate` production run is queued or in progress on the
  Actions pages before the first mutation, and re-confirm between mutations.
  A run that appears mid-window aborts the transfer: stop, re-record the
  rollback pointers and the backlog, and re-enter under a fresh hold.
- Record the hold on the transfer card thread with named owner
  acknowledgement, a start time and an expiry (at most 2h; release explicitly
  when done). An expired hold is not a hold: re-acknowledge before continuing.
- Release the hold when the transfer is done or aborted: `gh variable delete
  PRODUCTION_HOLD_UNTIL`, then verify `gh variable list` no longer shows it.
  If the transfer rolled back, keep the hold until the cause is fixed.
- Source changes to this runbook or the pinned configs need ordinary
  exact-head CI and an independent review before they count as the packet.

## Transfer sequence (authorized Operator, serialized)

Run under the coordinated hold above with no deploy in flight. Re-verify
exact-SHA CI before each Cloudflare mutation. Detach before attach so two
consumers never exist. Tokens come from the environment, never argv.

```bash
# 0. Record the rollback pointers and the backlog (read-only).
PRODUCTION_HOLD_UNTIL="$(gh variable get PRODUCTION_HOLD_UNTIL)" || exit 1
npx --no-install wrangler deployments status --name two-web-next-production --json
npx --no-install wrangler queues consumer list two-web-next-production-sync-event
npx --no-install wrangler queues consumer list two-web-next-production-internal-action
npx --no-install wrangler queues info two-web-next-production-sync-event
npx --no-install wrangler queues info two-web-next-production-internal-action
# Record each queue's pre-transfer delivery state: the step-7 resume and any
# rollback resume only queues this transfer paused, and preserve pauses that
# predate it. wrangler queues info prints no delivery state, so the read is
# the Queues REST API's settings.delivery_paused, like the staging rollback
# (token from the environment, never argv). A failed or unknown read fails
# the run instead of recording a guess.
for q in two-web-next-production-sync-event two-web-next-production-internal-action; do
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
  echo "$q: pre-transfer delivery is $delivery (step-0 record)"
done
curl -fsS https://togetherweown.com/up
# Assert the transitional diff: only web-owned consumers/crons and Jobs with
# empty or absent schedules. Compare consumer settings to reviewed config.
node ci/check-production-triggers.mjs

# 1. Provision the three BOT secrets on the jobs Worker (names only above),
# then gate the attach on them. A missing secret stops here, before any
# consumer moves: without delivery credentials every bot job fails
# terminally and the backlog leaves the queue needing manual replay.
node ci/check-jobs-secrets.mjs --env=production

# production-jobs-handoff.yml was removed with the old setup layer (#3520) and
# is not replaced yet: its `gh workflow run` steps below need a separately
# authorized operator run until it is.
# Use the CI-verified checkout for the commit serving production /up. Require
# the protected preflight to pass before step 2 and record its run URL.
DEPLOY_SHA="$(git rev-parse HEAD)" || exit 1
printf '%s' "$DEPLOY_SHA" | grep -Eq '^[0-9a-f]{40}$' || { echo "DEPLOY_SHA is not an exact commit SHA: $DEPLOY_SHA" >&2; exit 1; }
gh workflow run production-jobs-handoff.yml --ref main \
  -f "sha=$DEPLOY_SHA" -f "hold_until=${PRODUCTION_HOLD_UNTIL:?}" -f preflight_only=true

# 2. Pause delivery (reversible; producers keep enqueueing, backlog retained).
npx --no-install wrangler queues pause-delivery two-web-next-production-sync-event
npx --no-install wrangler queues pause-delivery two-web-next-production-internal-action

# 3. Detach: remove the web Worker's existing consumers explicitly. A
# versions promotion never detaches: without the removes the next step
# collides with the still-attached worker:two-web-next-production consumer.
for q in two-web-next-production-sync-event two-web-next-production-internal-action; do
  # Capture before parsing: a failed list piped into grep reads as "no
  # consumer" without pipefail, and the attach then collides with the
  # still-attached web consumer. A failed list fails the run instead.
  # Uses --json with exact script-name matching: table grep would match the
  # queue name inside wrangler's empty-list message (No consumers found for
  # queue "two-web-next-production-sync-event"), so re-entry after the web
  # consumer is already gone would try to remove a nonexistent consumer.
  out=$(npx --no-install wrangler queues consumer list "$q" --json) || exit 1
  present=$(CONSUMERS_JSON="$out" QUEUE="$q" node -e '
    const d = JSON.parse(process.env.CONSUMERS_JSON);
    if (!Array.isArray(d)) { console.error(process.env.QUEUE + ": consumer list is not an array"); process.exit(1); }
    console.log(d.some((c) => (c.script ?? c.script_name ?? null) === "two-web-next-production") ? "yes" : "no");
  ') || exit 1
  if [ "$present" = "yes" ]; then
    npx --no-install wrangler queues consumer remove "$q" two-web-next-production
  else
    echo "no two-web-next-production consumer on $q"
  fi
done
npx --no-install wrangler queues consumer list two-web-next-production-sync-event
npx --no-install wrangler queues consumer list two-web-next-production-internal-action
# Both lists are empty; messages accumulate, none are lost.

# 4. Attach: dispatch from main with the approved candidate and current hold.
# The workflow rechecks release evidence, the live web SHA and the transport.
gh workflow run production-jobs-handoff.yml --ref main \
  -f "sha=$DEPLOY_SHA" -f "hold_until=${PRODUCTION_HOLD_UNTIL:?}" -f preflight_only=false
# Find the exact run with gh run list --workflow production-jobs-handoff.yml.
# Require its post-attach readback to pass. To abort, cancel the attach run and
# confirm it has stopped before Rollback. Use Rollback on failure or cancellation.
npx --no-install wrangler queues consumer list two-web-next-production-sync-event
npx --no-install wrangler queues consumer list two-web-next-production-internal-action
# Each list shows exactly worker:two-web-jobs-production, once.

# 5. Clear the web Worker's schedules through the domain-safe API. `wrangler
# triggers deploy --env production` is banned: it re-syncs the apex and
# fails 100117. PUT replaces the whole schedule set; read back until the web
# script holds none and the jobs script holds both. If the API refuses an
# empty replacement, stop and reconcile per runbook.md instead of forcing it.
CF_TOKEN="$CLOUDFLARE_API_TOKEN" CF_ACCT="$CF_ACCOUNT_ID" node -e '
  const token = process.env.CF_TOKEN;
  const acct = process.env.CF_ACCT;
  (async () => {
    for (const [script, crons] of Object.entries({
      "two-web-next-production": [],
      "two-web-jobs-production": ["*/10 * * * *", "0 0 * * *"],
    })) {
      const put = await fetch("https://api.cloudflare.com/client/v4/accounts/" + acct + "/workers/scripts/" + script + "/schedules", {
        method: "PUT",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify(crons.map((cron) => ({ cron }))),
      });
      const updated = await put.json();
      if (!updated.success) { console.error(JSON.stringify(updated.errors)); process.exit(1); }
      const read = await fetch("https://api.cloudflare.com/client/v4/accounts/" + acct + "/workers/scripts/" + script + "/schedules", {
        headers: { authorization: "Bearer " + token },
      });
      const live = await read.json();
      if (!live.success) { console.error(JSON.stringify(live.errors)); process.exit(1); }
      const got = (live.result?.schedules ?? []).map((s) => s.cron).sort();
      if (JSON.stringify(got) !== JSON.stringify([...crons].sort())) {
        console.error(script + " schedules mismatch: " + JSON.stringify(got));
        process.exit(1);
      }
    }
    console.log("live schedules ok: web owns none, jobs owns both crons");
  })();
'

# 6. Verify: the probe is clean, exactly one owner per queue and cron.
node ci/check-production-triggers.mjs
npx --no-install wrangler deployments status --name two-web-next-production --json
npx --no-install wrangler deployments status --name two-web-jobs-production --json
curl -fsS https://togetherweown.com/up

# 7. Resume the existing transport and reconcile. Resume only queues the
# step-0 record shows were active before the transfer: a queue paused before
# the transfer stays paused (skip its resume line).
npx --no-install wrangler queues resume-delivery two-web-next-production-sync-event
npx --no-install wrangler queues resume-delivery two-web-next-production-internal-action
curl -fsS https://togetherweown.com/up
# Re-read delivery state as in step 0. Watch health and Jobs errors for at
# least 30 minutes and roll back on regression.
```

Backlog is reconciled, never purged: queue names are unchanged so transport
messages survive the redeploys; the Postgres ledger plus the single-flight
advisory lock serialize the cron passes; tracked sends with the unique lock
and immutable idempotency keys keep bot side effects from duplicating. Do not
purge, delete/recreate queues, age-delete ledger rows or clear unique locks
as a shortcut. Never `wrangler queues purge` here.

Brief double-ownership of the crons between steps 4 and 5 is safe by
construction: the reconcile pass takes the Postgres single-flight advisory
lock, and the prune pass is an idempotent delete. Double-ownership of a
consumer is never safe, which is why step 3 detaches before step 4 attaches.

Record with the transfer evidence: the step-0 readouts (including the
pre-transfer delivery state per queue), the probe outputs at steps 0 and 6,
the secrets-gate pass, both jobs versions, the before/after consumer lists
and schedule read-backs, and the before/after `/up` queue envelopes
(pending/delayed/failing counts). The transfer is done when the step-6 probe
exits 0 and delivery is resumed.

## Rollback (restores ownership once)

Rolling back a Worker version never restores queue-side consumers or trigger
schedules: `wrangler rollback` only changes which version is active. Move
both back explicitly. The jobs production Worker has no prior application
version on its first transfer, so there is no jobs version to roll back to —
detach it instead.

**Today this cannot be used. Fix forward.** Production web builds have no queue
or daily handler. Taking the queues from Jobs would stop bot delivery and
taking the crons would stop the seven-day expiry of unconfirmed alert addresses.
The block in step 3 refuses such a build before it pauses or moves anything.
Leave both queues and both crons on Jobs. Use these steps only after a web build
passes the check.

Where migration 1060 is applied, finish steps 1 and 2 of
[Roll back past the sign-in dates](jobs-handoff.md#roll-back-past-the-sign-in-dates)
first. `ACCOUNT_GAME_RETENTION_ENABLED` must be exactly `"false"` on both
Workers. Then [prove](jobs-handoff.md#roll-back-past-the-sign-in-dates) the
serving web version as in step 3 there. Prove the serving Jobs version into a
second file too. Without it you cannot use step 3 below to come back.

1. Keep the promotion hold until the cause is fixed (see Coordinated hold).
   Cancel or reject every waiting, queued, or running `deploy-production`
   run first, so that none deploys over this,
   then confirm the live versions and re-read the consumer lists and live
   schedules. The step-0 record stays immutable: never overwrite the
   pre-transfer version pointers.
2. Record each queue's delivery state and consumers again, as in step 0 of the
   transfer.
3. Set `WORKER=two-web-next-production` and its serving `TARGET_VERSION`,
   `TARGET_COMMIT` and `PROOF`. Run the block once to check. It changes nothing.
   Run it again with `MOVE=yes` to pause delivery and move both queues and then
   both crons. It checks the serving version again before every move, because a
   deploy can land in between. It never runs `wrangler triggers deploy`.

   ```bash
   (
     set -euo pipefail
     : "${WORKER:?}" "${TARGET_VERSION:?}" "${TARGET_COMMIT:?}" "${PROOF:?}" "${CF_ACCOUNT_ID:?}" "${CLOUDFLARE_API_TOKEN:?}"
     stop() { echo "STOP: $1" >&2; exit 1; }
     web=two-web-next-production jobs=two-web-jobs-production
     case "$WORKER" in
       "$web") from=$jobs ;;
       "$jobs") from=$web ;;
       *) stop "WORKER must be $web or $jobs" ;;
     esac
     queues="two-web-next-production-sync-event two-web-next-production-internal-action"
     proven() {
       node ci/expiry-proof.mjs serving "$WORKER" "$TARGET_VERSION" "$TARGET_COMMIT" "$PROOF" >&2
     }
     owners() {
       npx --no-install wrangler queues consumer list "$1" --json | jq -r --arg web "$web" --arg jobs "$jobs" \
         '.[] | (.script // .script_name) | if . == $web or . == $jobs then . else error("unexpected consumer") end'
     }
     schedules() {
       curl -fsS -H @<(printf 'authorization: Bearer %s' "$CLOUDFLARE_API_TOKEN") -H 'content-type: application/json' "${@:2}" \
         "${CLOUDFLARE_API_BASE_URL:-https://api.cloudflare.com/client/v4}/accounts/$CF_ACCOUNT_ID/workers/scripts/$1/schedules"
     }
     crons() {
       schedules "$1" -X PUT --data "$2" | jq -e .success >/dev/null
       schedules "$1" | jq -e --argjson want "$2" '(.result.schedules | map(.cron) | sort) == ($want | map(.cron) | sort)' >/dev/null
     }

     proven || stop "$WORKER is not proven. Nothing changed. Leave the queues and crons where they are and fix forward"
     for q in $queues; do owners "$q" >/dev/null || stop "cannot read the consumers of $q. Nothing changed"; done
     [ "${MOVE:-no}" = yes ] || { echo "OK to move"; exit 0; }

     trap 'echo "STOP: the move is not finished. Keep delivery paused and recover as below" >&2' EXIT
     for q in $queues; do npx --no-install wrangler queues pause-delivery "$q"; done
     for q in $queues; do
       proven
       have=$(owners "$q")
       if grep -qx "$from" <<<"$have"; then npx --no-install wrangler queues consumer remove "$q" "$from"; fi
       grep -qx "$WORKER" <<<"$have" ||
         npx --no-install wrangler queues consumer add "$q" "$WORKER" --message-retries 10 --batch-size 10 --batch-timeout 5
       [ "$(owners "$q")" = "$WORKER" ]
     done
     proven
     crons "$WORKER" '[{"cron":"*/10 * * * *"},{"cron":"0 0 * * *"}]'
     proven
     crons "$from" '[]'
     proven
     trap - EXIT
     echo "moved to $WORKER, delivery paused"
   )
   ```

4. If the block stops after it started moving, delivery stays paused. Producers
   keep enqueueing and nothing is lost.
   - If the web version still passes, fix the cause and run the block again. It
     skips what is already done.
   - Otherwise go back. Run the same block with
     `WORKER=two-web-jobs-production` and the serving Jobs version, its commit and
     its proof.
   - If neither passes, do not move anything by hand. Deploy a fix before the
     daily pass at 00:00 UTC.
5. Verify: the probe reports exactly the step-0 transitional diff again
   (web owns everything, jobs holds nothing) — that output proves the
   restore. Re-read both consumer lists (exactly
   `worker:two-web-next-production`, once per queue) and confirm
   `https://togetherweown.com/up` is healthy or degraded.
6. After going back to Jobs, `node ci/check-production-triggers.mjs` must exit 0
   instead. Either way
   [confirm the next daily pass](jobs-handoff.md#roll-back-past-the-sign-in-dates).
7. Resume delivery per the step-0 pre-transfer record, after re-confirming
   the hold is active, no deploy or migrate run appeared, and `/up` is
   healthy or degraded: resume a queue the transfer paused (active at step
   0, paused now) and a queue only this rollback paused; leave a queue
   paused before the transfer paused. Never purge, delete/recreate queues,
   age-delete ledger rows or clear unique locks.

A Worker rollback does not undo schema, data, Discord side effects or queue
messages. Keep required bindings in place; never delete a queue to roll back.

## Steady state after the transfer

Later production trigger changes go through [runbook.md](./runbook.md)
("Production trigger reconciliation"), which reconciles only the changed
trigger kind without touching the apex.

Jobs deploys with every merge to `main`, after the
[release gate](operations/03_release.md#production-release-gate). `deploy-production.yml`
deploys it last and reads back that cleanup is off. To redeploy, dispatch that
workflow from `main`. Record the run and the Jobs version before and after. Watch
Jobs and Web health for at least 30 minutes.

For the first Jobs release with an IndieGala product map, set
the Game Data API URL and key on the Jobs Worker as a separately authorized
operator step. The workflow that copied them was [removed with the old setup layer](https://github.com/TogetherWeOwn/two-web-next/pull/3520).
Check the sponsored redirect before enabling IndieGala and
record the offer and Worker allocation in the release task.

After a failed Jobs deploy, run `wrangler deployments list --name two-web-jobs-production`.
**The checked switch is the only way to move Jobs to an earlier version.** It is in
step 3 of [Roll back past the sign-in dates](jobs-handoff.md#roll-back-past-the-sign-in-dates).
Start at step 1 there and verify schema and retention compatibility. An older
Jobs version ignores the dates and restores its own cleanup setting. The target
check must print `OK to switch` before any traffic moves, and the step 1 read-back
must print `true` afterwards. Then confirm the next daily pass. If the check
refuses, [fix forward](operations/03_release.md#seven-day-expiry-fix-forward). If an
older version already serves,
[replace it before 00:00 UTC](operations/03_release.md#if-an-older-jobs-version-already-serves).
Confirm the restored observability and tail settings and repeat the health watch.
