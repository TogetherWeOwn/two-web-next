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
wrangler.jobs.jsonc --env=""`, never in a file, PR, log or argv value:

- `BOT_ENDPOINT_URL`, `BOT_KEY_ID`, `BOT_SHARED_SECRET` — required for
  delivery. A missing value fails every bot job terminally (`BotTerminalError`,
  `queue.failing` alert, never acked as success). Confirm present before
  resuming delivery or replaying real messages. The staging deploy workflow
  enforces this fail-closed (`node ci/check-jobs-secrets.mjs` runs before the
  jobs Worker deploy and refuses when any of the three names is absent), so a
  deploy can never attach the jobs consumer without them.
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

Alerts use the Game Data API price unless the deals sync has a newer US price
for the same Steam app. The Worker checks again before each message and ignores
local offers outside their validity window or while Steam is paused. The Game
Data API has no price for a free game, so such an alert needs a current zero
price from the deals sync.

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

**Keep email signup closed in production.** No Worker passes `addressExpiry` to
`pgPruneStores` yet, so nothing deletes an unconfirmed address after its seven
days, even with `ACCOUNT_GAME_RETENTION_ENABLED=true`. The code does not refuse
signup in that state. Leave `PRICE_ALERT_MAILER` unbound on the production Kit
web Worker until a release passes the recorded decisions and a staging pass with
synthetic accounts shows that a 167-hour address stays, a 168-hour address goes
and a stop holds. The 12-month prune does not depend on this.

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
Release Reviewer must verify that the live Privacy Policy discloses the
recorded sign-in date, in HTML and Markdown, and that Privacy & Legal has
signed off on that disclosure. Versions 16 to 18 do not contain it. Record the
served versions, verification time and sign-off privately. Hold the rollout if
any evidence is missing. Merging to `main` deploys automatically.

Each successful PostgreSQL sign-in records a date even with cleanup disabled,
without a roster update and without any saved items. Keep that date solely
for inactivity cleanup until member erasure. Disabling cleanup does not stop
collection. This release gate is independent of permission to activate pruning.

Apply migration 1060 before updating sign-in, erasure or Jobs. It leaves the
start empty. Keep account cleanup disabled. An old roster date cannot prove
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
2. Recheck the live notice and sign-off. Only after continuous coverage
   is verified, an authorized operator runs
   [the start statement](operations/account-retention-start.sql) once with the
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
   The seven-day expiry of unconfirmed addresses is independent of these dates.
4. Before rolling back to an older issuer, stop account cleanup, drain active
   prunes and record the interruption before restoring traffic. An old issuer
   cannot signal a gap automatically. If coverage breaks or becomes uncertain,
   keep cleanup off and have the operator record the interruption once with
   `UPDATE account_retention_start SET interrupted_at = statement_timestamp() WHERE interrupted_at IS NULL`.
   Verify the original start remains unchanged. Leave both tables in place.
   Require a separate reviewed recovery before resuming. Never clear the
   interruption or move the start on retry.

The daily `model:prune` cron uses `ACCOUNT_GAME_RETENTION_ENABLED=true`
independently of the send flag. Use the [isolated retention drill](operations/retention-drill.md)
with synthetic old and recent accounts. Include a saved edition without a wishlist entry and
verify the [same 12 UTC calendar month cutoff](retention-ledger.md) for both.
Include a successful login with a blocked roster refresh. Sweep its expired
session, then run another prune and verify the saved data survives.
Production activation requires the approved retention disclosure to be published,
[member-data release evidence](config.md#member-data-release-evidence) in the
release PR for wishlist and saved edition retention and delivery logging, and
the [production release gate](operations/03_release.md#production-release-gate).
Before activation record isolated hosted staging results on the exact protected
main candidate, separate proof of real sign-in coverage, and a verified backup
and restore rehearsal. The synthetic Jobs drill cannot prove issuer coverage.
Use the protected workflow for the current production cron owner. The [production handoff](production-jobs-handoff.md)
records how to verify ownership. Disable the retention flag to stop future
prunes and use the rehearsed recovery if already-deleted rows need restoring.

### Rolling back with stored alerts

An alert is active only while `alert_added_at` equals `added_at`. When it ends,
that copied date must be removed at once. Code from before migration 1061 does
not know the column. It leaves the date behind when a member cancels, and its
Jobs can send an alert the member already ended. Cleaning up later does not
repair that, so older code may not serve while anyone can store an alert.

`src/games/alert-contract.txt` holds the number of the alert storage rules a
commit follows. A Worker version is compatible when its tag names a commit with
the same number as the checkout you run the script from. A version without a
commit tag is unknown and treated as incompatible. A dashboard change or
`wrangler secret put` can create one. Deploy again to replace it with a tagged
version. Raise the number when older code would mishandle rows that new code
writes. From then on the scripts of older commits refuse, so run them from a
checkout with the new number.

Apply migration 1061 before the new code runs. List saves and alert delivery fail
without it. Move a version, back or forward, only with this script:

```bash
scripts/rollback.sh <production|staging> <web|jobs> <version-id>
```

It needs the Cloudflare token and account ID and the migration database secret
of that environment: `PRODUCTION_DATABASE_URL` with
`PRODUCTION_MIGRATION_IDENTITY_SHA256`, or `PLANETSCALE_STAGING_DATABASE_URL`.
`scripts/deploy.sh` checks before the migration, and again in each traffic step
and in the Jobs deploy. The first step also decides about the
[way back](#when-a-release-fails).

Production releases with `scripts/deploy.sh`. Staging releases by hand, web first
and then Jobs of the same commit:

```bash
npm run deploy
npm run deploy -- jobs
```

`npm run deploy` builds the Kit app, uploads it, checks it and only then moves
traffic. It leaves the domain and the crons alone. With `jobs` it does the same for
Jobs, and then sets the crons and queue consumers from `wrangler.jobs.jsonc`. It takes
`--var NAME:value` last, and needs the same secrets as the rollback script.

Both releases upload Jobs as a version and move the traffic in a request of its own. A
full `wrangler deploy` of Jobs would do both in one request, because Jobs has a Durable
Object class (`LiveHub`), and nothing could check or record that switch. Cloudflare
[documents](https://developers.cloudflare.com/workers/versions-and-deployments/gradual-deployments/with-durable-objects/#durable-object-class-lifecycle-changes)
that a version which adds, renames or deletes such a class cannot be uploaded this way.
A production release with such a change then stops at the upload, before the migration and
before any traffic moves. No script here releases it. Bring it to Engineering as a
decision of its own.

Every switch goes through `ci/traffic-gate.mjs`. It runs wrangler without the API
token and passes its requests on. When wrangler asks to move traffic, the gate
locks out other commands, checks, records the version in
`drizzle.worker_switches`, and only then sends the request. Besides reads, it
sends only what this needs: the traffic and log settings of web and Jobs. It
refuses every other write, such as an upload, a cron, a domain, a DNS record or
another Worker. So a full `wrangler deploy` stops at its first write.

A raw `wrangler rollback`, `wrangler deploy`, `wrangler versions deploy` or
dashboard rollback skips the check. Do not use them for these Workers.

The release scripts also refuse to go on unless the checkout is exactly the
commit in the tag, with no local edits or new files. They look before the build
and again after the upload. They do not compare installed packages, so run
`npm ci` and `npm ci --prefix web --include=dev` first.

What the check allows:

- **A compatible version.** Web and Jobs can move separately and in either
  order. Delivery does not need a pause. Once members can save alerts, web must
  keep `ACCOUNT_PRICE_ALERTS_ENABLED` on, because they cannot cancel in the
  profile without it. The script refuses a web version without it, also while no
  alert is stored. To stop messages, turn it off on
  [Jobs only](#turn-delivery-off).
- **Only the Kit app for web.** A build of the root `wrangler.jsonc` has the same
  commit and flags, but also handles queues and crons, which belong to Jobs. From
  before Hono was removed, it also lacks the routes that cancel an alert or stop
  messages. The check knows Kit by the handlers Cloudflare lists for the version.
  Kit exports only `fetch`.
- **An older or unknown version.** Only when nothing can go wrong with it: the
  flag is off in that version, in every web and Jobs version that served in the
  last 15 minutes and in every version an unanswered request can bring in, no
  row holds an alert or a copied date, and no transaction on the game lists is
  open. Versions carry their own recorded variables, so turning the flag off
  first does not help if the older version recorded it on. A 15-minute wait
  covers Jobs runs that were still going.
- **Turning alerts on.** Only when no incompatible web or Jobs version served in
  the last 15 minutes, and no unanswered request can still bring in such a
  version or a web version with alerts off. Release the code with alerts off
  first. Then turn them on by moving web to the uploaded version with the
  script, and deploy again.

**When two commands overlap**, both are safe to run. The second one counts a
version that the first may still switch to as already serving. It is refused with
"an unanswered request may still switch to it" if the two do not fit together.
Run it again when the first has finished. If another command is checking at that
moment, it waits up to a minute and then stops by itself. If Cloudflare confirms both,
the switch that it made last stays, also if its command decided first. Nothing takes
that one back, so check what serves and move again if it is the wrong one.

**When a command is killed or Cloudflare does not answer**, its switch may still
happen, however much later. The version counts as serving until a deployment
proves the switch: one of the same Worker, with the same versions, that starts
its message with the claim or has the ID that Cloudflare answered. The claim
also records the commit and the flags of the version. Cloudflare deletes a
version after 30 days unless it is deployed or among the 100 newest, and the
check does not need to read it again. Until there is proof:

- Alerts that are off stay off if the open request is for an older version or
  for web without alerts. Moves between compatible versions with alerts off, and
  whole releases of them, still work. If the older version lands meanwhile,
  nothing is stored that it could mishandle.
- If the open request turns alerts on, older versions and web without alerts are
  refused. Moves between compatible versions with alerts on still work.

To recover:

1. If the wrong version serves, move to a compatible one with the script. An
   open request does not block that.
2. Look for the proof. This needs the same secrets as the script and moves no
   traffic:

   ```bash
   node ci/alert-writers.mjs resolve <production|staging>
   ```

   It reads every deployment since the oldest open request, not only the 10 that
   wrangler lists. It ends each claim that a deployment proves and prints that
   deployment. It fails while another claim is open, and names it. If it could not
   read the list to the end, it says so. The claims that it names may then have
   landed.
3. If an older version had landed, move forward and wait 15 minutes. Then turn
   alerts on.

#### When nothing proves a switch

Keep alerts off. Later releases and rollbacks between compatible versions go on. A
release that was requested before you made a move
[stops](#moving-web-or-jobs-while-a-release-runs).
`resolve` prints the claim, the version, the time and Cloudflare's answer with
its Ray ID, if there was an answer. None of these is proof that the request is
gone:

- time that has passed
- no deployment in the list, because one can be deleted, listed without its
  message, older than the last 1000 or so that `resolve` reads, or still come
- the same command run again, which proves only itself
- a deployment of the same version without the claim
- a version that Cloudflare no longer shows

What would settle it is the deployment with the claim, or Cloudflare's written
confirmation that this one request, by Ray ID and time, was discarded and can no
longer be carried out. No command accepts such a statement. Bring it to
Engineering as a decision of its own. Do not delete or edit rows in
`drizzle.worker_switches` to get past a refusal.

**When the database is down**, no switch can be recorded, so the script makes
none. Run it again when the database is back. Only a release that had already
moved traffic can still go back.

**When the script refuses**, it has changed nothing and names what is missing. If
no compatible version exists, there is no safe rollback. Fix forward, or upload a
compatible build with `--tag <commit>` and move to it.

#### Moving web or Jobs while a release runs

A move with `scripts/rollback.sh`, of web or of Jobs, stops every release that somebody
requested before it, until that release has moved the traffic of Jobs. The request is the
manual start of the
[Deploy production](../.github/workflows/deploy-production.yml) workflow. So your move also
stops a release that still waits behind another one, one that is being set up, and a later
re-run of an old one. The release looks for the record of your move, not at what web serves.
So it also stops if Cloudflare did not confirm the move, does not list it yet, or already
served that version. The release moves no more traffic, and its deploy job fails with
"Another command has moved web since" or "Somebody moved web or Jobs by hand after this
release was requested". Only a move that Cloudflare rejected, or that the script refused,
changes nothing.

What web serves then depends on how far the release was:

- **Not yet moving web** nothing changes.
- **Below 100%** web goes back to the version from before the release, unless your move
  already serves.
- **At 100%** web keeps the new version until your move serves. Going back could replace
  your move.

A move of Jobs stops the release in the same way, so below 100% web goes back then too.
Jobs keeps the version that it serves, or your move of it.

If the script says that Cloudflare did not confirm the switch:

1. Run it again. A move that is confirmed settles what web serves.
2. If your move lands later, it stays, also after more looks. It does not have to land
   for the next release.
3. When the `Recover production` job has ended, check what web serves. Cloudflare cannot
   make a switch depend on what serves, so the way back of the release can replace a move
   that lands at the same moment. That job or the next scheduled look then moves web to
   your version again. The same can happen if a release fails that cannot reach the
   database, while Cloudflare does not list your move yet.

The automatic way back of a failed release is not a move by hand. A release that waits
behind the failed one and its `Recover production` job goes on, unless you moved web or
Jobs since it was requested.

A stopped release does not go on, and a re-run of it stops again. **A release that is
requested after your move is the newer decision and goes over it.** Merging to `main` alone requests nothing. Cancel a waiting deploy if web should stay where you moved it. To release `main` after all,
start "Deploy production" as a new run. If a release was requested less than a minute after
your move, the clocks of GitHub and the database cannot tell which came first, and it stops
too.

The workflow asks GitHub when its run was created. If GitHub does not answer, nothing is
released. Re-run it then. `scripts/deploy.sh` outside the workflow counts as requested when
it starts.

A move without these scripts, in the dashboard or with wrangler, leaves no record. The
release stops at it only if Cloudflare lists it before the next step.

The Jobs deploy comes after the web part, and your move stops it until Jobs gets the
traffic, also a move that Cloudflare did not confirm. The Tail Worker comes before it and
may already be the new one. The new Jobs version is uploaded, but it gets no traffic.

After Jobs got the traffic your move serves, but the release still sets the log settings,
crons and queue consumers of its own commit, and passes. If you move Jobs while the switch
of the release is on its way, Cloudflare can make that one last, and Jobs then serves the
version of the release although your move succeeded. The release takes Jobs back to your
version and fails, before it sets crons or queue consumers. If it did not get an answer, the
`Recover production` job or the next scheduled look does that.

Cloudflare can list a deployment later than it confirmed it. So the release reads the list
again for about a minute after its Jobs deploy. If its own switch or a move of yours is
still missing, the release moves nothing more and fails with "Nobody can tell which version
Jobs should serve". Jobs then serves what it served, but the stored alerts are not settled,
and the crons and queue consumers of the release are not set. No recovery does that later.
When Cloudflare lists the deployment, start "Deploy production" as a new run. To settle
only the alerts, run this with the same secrets as the script:

```bash
node ci/alert-writers.mjs settle production
```

#### When a release fails

A production release moves web in steps of 5%, 50% and 100%. When a step or a
check fails, web goes back to the version before, also while the database is
down. The first step makes that possible. It records the way back together with
the step, and is refused if the version before could not safely return. From then
on every other command counts that version as one that may return, and is refused
with "a release may still go back to it" if the two do not fit together.

The release uses that record once and never after another command has moved web. It
then closes the record for good, first in its own file and then in the database, so
the next step of the job cannot use it either. While a step of the release has no
answer, the record stays usable, because that step may still land.

The release knows its own steps by the ID that Cloudflare answered. Before each step
the last one still has to be the newest deployment in Cloudflare's list, and nobody may
have [moved web or Jobs with the script](#moving-web-or-jobs-while-a-release-runs) since
the release was requested.

A step can get no answer and be listed without a message:

- **At 5% or 50%** web serves two versions. Only a release may do that, so the release or
  the next look takes the split for that step and goes back. A look cannot see the shares,
  so it also ends a split of the same two versions that somebody made in the dashboard
  after that step.
- **At 100%** it may be the step or a move by somebody else. The release fails, web stays
  as it is, and looks fail until you move web with `scripts/rollback.sh`.

What follows depends on what went wrong:

- **The deploy job was canceled or ran out of time.** GitHub kills the script.
  The next step of the job goes back with the same record.
- **Cloudflare did not answer, or the machine died.** A new try needs the
  database. The `Recover production` job makes it. It runs after a failed or
  canceled deploy and waits up to 6 hours for the database. It ends when web no
  longer serves the failed release and a step without an answer is 15 minutes
  old. Later releases queue behind it. It keeps the secrets it started with, so
  cancel it if one of them was wrong.
- **Something happens after that job.** The database can stay away for longer, and
  Cloudflare can still make a switch that it never answered. The
  [Scheduled production recovery](../.github/workflows/recover-production.yml)
  workflow looks every 15 minutes and takes web and Jobs back without a new release.
  Both recovery jobs check that their commit is still the head of `main` and that
  its `Check` passed before reading production credentials. If either check fails,
  recovery waits for a later successful run. Every release also checks web before migration.

To look now, start that workflow by hand, or use this with the same secrets as the
script:

```bash
node ci/web-release.mjs recover production
```

What to know about a look:

- **A switch without an answer never beats a newer decision.** If a step, a way back
  or a rollback without an answer lands late over a newer release, web goes back to
  that newer release. A release that did not finish never counts.
- **A switch that Cloudflare confirmed at once stays.** If two commands moved web at
  the same time and Cloudflare confirmed both, no look changes what landed last, also
  if that command decided first. A release fails when it replaced another move this
  way. `scripts/rollback.sh` does not.
- It moves web only through the gate, with the checks above. If the version that
  should serve is refused, web stays as it is and the look fails.
- It leaves a release alone that made a step in the last 15 minutes, because that
  may still be running. If you know that the release of a commit is over, add
  `<commit> --wait`. Once a look has counted a release as failed, that is final. If the
  release was still running, it fails at its end. If the record of its end reaches the
  database later, that changes nothing.
- **It fails and moves nothing when nobody can tell what should serve.** Every look
  then fails and no release starts. Move web to the right version with
  `scripts/rollback.sh`, which also records that decision. This happens when:
  - a switch without an answer landed over a move that was made without these
    scripts
  - web serves two versions, and no step of a failed release explains it
  - web has to go back to one of two moves that Cloudflare lists with the same time,
    and one of them was made without these scripts
  - a deployment is listed without a message, or with an empty one, and may be a new
    move or an old one
  - Cloudflare's list of deployments contradicts itself or cannot be read as far as
    this needs, or it lacks a later switch that Cloudflare had confirmed, also one of a
    release that failed
  - the list does not reach back far enough. After a late switch it has to show a
    deployment from before that switch was decided. After failed releases it has to
    show the one before them. A look reads about 1000 deployments at most.
- If Cloudflare does not list the move of `scripts/rollback.sh` either, web has moved,
  but the script and every look fail until Cloudflare lists it. The gate has recorded
  what Cloudflare answered, and `node ci/alert-writers.mjs resolve production` prints it.
- It also fails while the database is down or Cloudflare cannot be read. The next
  look tries again. It does not fail because an old switch without an answer cannot
  be looked up. It says so and goes on, because that switch stays open anyway.
- After a release died, web is right again about half an hour later, or at the first
  look after the database returned. GitHub can start a look late or skip one. It
  tells the person who last changed the schedule about a failed look.
- **It then looks at Jobs.** If an older switch landed over a newer one, Jobs goes back to
  the newest decision that took effect. When two manual Jobs moves overlap and
  Cloudflare confirms both, the last to land stays. A release switch that lands
  over a newer manual move still yields to that move. A move of Jobs without
  these scripts stays. The look
  fails and leaves Jobs as it is if it cannot tell, because such a move and an older switch
  both came later, a deployment has no message and may be either, or Cloudflare does not
  list the newest one or a later way back. It reads the list again for about a minute
  first. Move Jobs to the right version with `scripts/rollback.sh` then. A
  release does not wait for that, because its own Jobs deploy is a newer decision.

What else to know about a failed release:

- The deploy job fails when a release passed every check but could not confirm that its
  end was recorded. What web serves then depends on the database:
  - If it answers again while the deploy script or the next step of the job still tries,
    web goes back, and no later look returns to that release.
  - If it answers only later and the end was not recorded, the first look takes web back.
  - If it answers only later and the end was recorded, only the answer was lost. The
    release counts as finished, so web keeps it and later looks return to it.

  Deploy again in each case. The Jobs deploy of that release did not run.
- Cloudflare cannot make a switch depend on what serves. If someone moves web at
  the same moment, the later request wins. The release then fails and names the
  deployment that it replaced.
- If the machine died, the way back stays open, because nobody can know whether it
  was sent. The same happens if the database stays away until the deploy job has
  ended. That changes nothing between compatible versions. If the version before was
  an older one, alerts stay off
  ([When nothing proves a switch](#when-nothing-proves-a-switch)).

#### What the script does after a move

After the move the script settles the stored alerts. If an incompatible version
served in the last 15 minutes while alerts were in use, it waits until that time
has passed and open transactions have finished, then looks again. If it is
interrupted, run the same command again.

- **Ended alerts are cleared.** The member canceled, or the game changed lists
  after the save.
- **Alerts saved through older code send nothing at first**, because that code
  does not copy the list date. The gate prints how many there are before it
  moves traffic. After the wait, the script makes each one active again if it can
  prove that every web version that served since the save removes the save time when
  an alert ends. The deployment list alone is no proof, because one can be missing
  from it. So the gate records which deployment each confirmed switch of web
  replaced, and the proof reaches back only as far as these records and the list
  agree, within the last 10 deployments.
- **The rest stay stored and silent.** Code from before price alerts, an unknown
  version or a deployment that is not listed may have ended them without a trace.
  The same goes for everything saved before a move that was made without these
  scripts, or that got no answer. The script prints how many. A member who still
  wants one has to save it again.
- Active alerts, second channels and alerts saved again meanwhile stay as they
  are.

The scripts cannot see a move that was made without them and that Cloudflare never
lists. The gate then does not wait 15 minutes for that version to finish. If the move
fell into the seconds between a command's decision and its switch, the proof above
misses it too. So do not move web or Jobs in the dashboard or with wrangler alone. If
someone did, keep alerts off, wait 15 minutes, and then move to the right version with
`scripts/rollback.sh`.

Deploying a revert from `main` requires the same check. A revert that
drops migration 1061 is also refused by `ci/db-migrate.mjs`. Never revert the
check, the rules number and the alert code together while alerts are stored.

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
Cloudflare dashboard (the Worker's Settings, Variables and Secrets). Keep the
web flag on so members can still cancel. A pass already running can send DMs
for the rest of its 10-minute budget.

For an emergency stop on staging, use
`scripts/rollback.sh staging jobs <version-id>` with a known compatible version
whose delivery flag is false or whose staging bot token is absent. Check the
serving version and its settings again. If no such version is available, use
the flag-off release above. Do not rely on `wrangler secret delete` after a
stopped deploy. An uploaded version that never went live can cause error
10215, leaving the token in place. Do not promote that upload to clear the
error. If delivery must stop immediately, the custodian can invalidate the
dedicated staging bot token. Never reset the shared production bot here.

A late switch can restore a version with delivery enabled. Production's scheduled
recovery uses `recoverJobs` to restore the latest recorded decision when it can
prove an older switch landed over it. It cannot infer an unrecorded secret change.
Staging has no scheduled recovery. If `node ci/alert-writers.mjs resolve <production|staging>`
lists an unanswered Jobs switch, recheck which version serves and whether delivery
is off after it settles.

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
npm run deploy
# The release leaves crons alone. This removes them. It also confirms the domain:
# run it in a terminal and answer no if it offers to take the domain from another Worker.
npx --no-install wrangler triggers deploy --config web/wrangler.staging.jsonc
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
npm run deploy -- jobs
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

`scripts/rollback.sh` only changes which Worker version is active. Queue
consumers are queue-side attachments and cron schedules are trigger settings
applied outside versions, so rolling back both Workers alone leaves
`two-web-jobs` still owning both consumers and both crons. Move them back
explicitly after the version rollbacks (same pre-handoff settings the web
Worker ran with: `max_retries` 10, batch 10, timeout 5). First freeze the deploy lane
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
the consumer/cron move on main is not a freeze: a merge deploys nothing, so the
revert changes production only when a maintainer starts a deploy. Merge it
only after the manual rollback below is complete, and start no production deploy
before the revert is on main: until then main still carries the moved
consumers/crons and the three BOT secrets now exist, so a deploy would pass the
secrets gate, re-detach the web consumers and re-attach `two-web-jobs`, silently
reversing the rollback.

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

  # --- Preflight: stored price alerts (reads, no mutations) ---
  # Pre-handoff versions do not remove an ended alert completely. This stops
  # here, before delivery is paused, unless alerts are off and none is stored.
  : "${PLANETSCALE_STAGING_DATABASE_URL:?staging migration database URL}"
  export CLOUDFLARE_ACCOUNT_ID="$CF_ACCOUNT_ID"
  if [ "${FIRST_INSTALL:-0}" != "1" ]; then
    node ci/alert-writers.mjs check staging jobs "$GOOD_JOBS_VERSION"
  fi
  node ci/alert-writers.mjs check staging web "$GOOD_WEB_VERSION"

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
  # A lost reply can leave the switch live. Check before any further mutation.
  check_rollback_status() {
    local worker=$1 rollback_rc=$2 status_rc=0
    npx --no-install wrangler deployments status --name "$worker" --json || status_rc=$?
    if (( rollback_rc != 0 )); then exit "$rollback_rc"; fi
    if (( status_rc != 0 )); then exit "$status_rc"; fi
  }
  if [ "${FIRST_INSTALL:-0}" != "1" ]; then
    rollback_rc=0
    ./scripts/rollback.sh staging jobs "$GOOD_JOBS_VERSION" || rollback_rc=$?
    check_rollback_status two-web-jobs "$rollback_rc"
  else
    echo "FIRST_INSTALL=1: skipping jobs version rollback (no prior jobs version)"
  fi
  rollback_rc=0
  ./scripts/rollback.sh staging web "$GOOD_WEB_VERSION" || rollback_rc=$?
  check_rollback_status two-web-next "$rollback_rc"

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
  batch 10, timeout 5; triggers via the pre-handoff configs), but skip the `scripts/rollback.sh staging jobs "$GOOD_JOBS_VERSION"` line by setting `FIRST_INSTALL=1` and run only the pause, consumer, trigger and verify steps: there is no good jobs version to roll back to, and the command would default to the previous (bad or draft) version instead of failing.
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
