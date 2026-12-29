# Operations runbook: two-web-next

> **Workflow names after the setup change.** The old workflows were [removed with the old setup layer](https://github.com/TogetherWeOwn/two-web-next/pull/3520).
> Where this runbook names them: `deploy-production` is now
> [deploy-production.yml](../.github/workflows/deploy-production.yml), which runs
> `scripts/deploy.sh` when a maintainer starts a deploy, and tries to roll back when promotion
> fails, [which can fail too](#check-the-live-version); production migrations run inside that deploy; `deploy` / `deploy-staging` is
> replaced by label-triggered [PR previews](../.github/workflows/preview.yml);
> `rollback-production` is `scripts/rollback.sh production web <version-id>`.
> The other removed workflows (`e2e-staging`, the staging rollback drill, the watch,
> backup and repair workflows, and the old `deploy-production` modes such as `catalog` and
> `auth-refresh`) have no replacement yet, except that `rotate-web-secrets` replaces
> [`provision_secrets`](#secret-rotation-pointer-procedure-only): until they do, those
> steps are separately authorized operator actions, and gates that read their runs
> no longer run.

This is the Cloudflare Worker runbook, not the frozen Laravel/VPS runbook.
Start here for releases, queue incidents and database recovery; use
[observability triage](https://github.com/TogetherWeOwn/two-web-next/blob/f5b3e6b5ba08f198aa407f188fb3e36225c27b36/docs/runbook-observability.md) to go from a notification to a
likely PR, [log-line alerts](runbook-alerts.md) for fingerprints and
[shared Postgres](db-migrations.md) for migration ownership and backup policy.
The [parity matrix](parity.md) records what is implemented versus still missing.
Operations guidance (the index below, `/up` readiness, queues, deploy and
rollback pointers, alerts) applies to staging and, where a section names the
production binding, to production. Production is live: the apex serves the
production Worker (`two-web-next-production`) since 2026-10-10, and the
cutover closed on 2026-10-12 ([archived freeze note](cutover-freeze.md)).
For a production Worker-version rollback, [clear the production
queue](#clear-the-production-queue-before-recovery), then use
`scripts/rollback.sh production web <version-id>`
and the production bindings; it does not restore DNS. Production DNS recovery
to legacy requires the [recovery map](cutover-rollback.md#staging-dns-restoration-and-import-recovery-limits),
a validated incident procedure and the [standing legacy-origin precondition](#before-the-production-flip).
The staging rollback and DNS flip-back rehearsal is covered here. It is the kept pre-live rehearsal record. See
[Staging rehearsal](#staging-rehearsal-worker-rollback-and-dns-flip-back).
[Final import and reconcile](#final-import-and-reconcile) is the kept
historical record of the gated import, not a live procedure.
[Before the production flip](#before-the-production-flip) retains the cutover
context and the standing precondition for DNS recovery to legacy. The
inaugural [48h post-flip watch](#48h-post-flip-watch) ran 2026-10-10 00:52 UTC
to 2026-10-12 00:52 UTC and is closed; the section remains the watch
procedure. On a pager storm follow its Sev-1 path (contain, then
[roll back production](#production)).

**First responder index.** Match the symptom, open the section, run the first
read-only diagnostic, then escalate. Every diagnostic below is a read; do not
mutate, purge, roll back, migrate, rotate or restore from this table.

Scope: staging (pre-cutover) targets — the staging-first triage scope is retained now that production is live. Every host, Tail Worker and queue name
in this index is the staging binding unless a row names production
(`two-web-next-production`, `two-web-next-alerts-production`, the apex); never
triage a production incident with the staging targets. For production,
follow [Bad deploy](#deploy-and-record-the-rollback-pointer), which uses
`scripts/rollback.sh production web <version-id>` and the
production bindings for Worker-version recovery. For DNS recovery to legacy,
[cutover-rollback.md](cutover-rollback.md#staging-dns-restoration-and-import-recovery-limits)
is the staging rehearsal record plus a non-executable production recovery map;
follow its linked legacy-origin readiness precondition, which still applies.

| Symptom or alert | Runbook section | First read-only diagnostic | Escalate to |
| --- | --- | --- | --- |
| Any incident: start here | [Safety and escalation](#safety-and-escalation) | Re-read the authorization box; confirm staging-vs-production scope first (staging targets below do not triage production); record UTC time, commit, Worker version IDs, route/job and redacted error class; keep logs private | DevOps & Reliability Engineer; Director of Engineering for technical dead-ends |
| Moderator lost their Discord role but sessions still authenticate | [A moderator lost their role](#a-moderator-lost-their-role) | Confirm the Discord role removal first; dry-run `node --import ./bin/ts-hook.mjs bin/revoke-sessions.mjs --discord-id=<snowflake> --target staging` to read the active-session count (idle sessions expire within two hours); do not `--apply` from this table | DevOps & Reliability Engineer |
| Still signed in elsewhere after a fresh sign-in (`prior session sweep failed`) | [Still signed in elsewhere after a fresh sign-in](#still-signed-in-elsewhere-after-a-fresh-sign-in) | Read the `prior session sweep failed` warning by `request_id` in Observability per [runbook-logs.md](runbook-logs.md#privacy-and-boundaries); dry-run `node --import ./bin/ts-hook.mjs bin/revoke-sessions.mjs --discord-id=<snowflake> --target staging` to read the active-session count; do not `--apply` from this table | DevOps & Reliability Engineer |
| `GET /up` 503 (`db:error`, `pending_migrations` nonzero or `null`, `config:missing`) | [Read `/up` without mistaking liveness for readiness](#read-up-without-mistaking-liveness-for-readiness) | `curl -sS --max-time 10 https://next.togetherweown.com/up`; compare HTTP status, `db`, `pending_migrations` and `config` against the readiness tables | DevOps & Reliability Engineer |
| `GET /up` queue `degraded` (`pending >= 20`) or `unknown` with HTTP 200 | [Queue containment, drain and failed-job replay](#queue-containment-drain-and-failed-job-replay) | Same `GET /up`; read `queue.status`, `pending`, `oldest_ready_wait_age_seconds` and `ready_wait_severity`; `degraded + unknown` is lack of evidence, not recovery | DevOps & Reliability Engineer |
| `error.alert` flood or pager storm | [48h post-flip watch](#48h-post-flip-watch) | `npx wrangler tail two-web-next-alerts --search '"delivery":"ops.alert.'`; correlate `request_id` per [runbook-logs.md](runbook-logs.md); fingerprints are in [runbook-alerts.md](runbook-alerts.md) | DevOps & Reliability Engineer |
| `error.spike` alert (aggregate 5xx/error-rate or crash spike) | [Aggregate spike alarm](runbook-alerts.md#aggregate-spike-alarm-errorspike) | Read `script`, `build_sha`, `errors`/`crashes` and `error_rate` in the page; open the `logs` dashboard path for that script at the page timestamp and compare against the deploy that produced `build_sha`; crashes with no matching `error.alert` line mean unhandled exceptions or CPU/memory limit kills, so search by outcome, not fingerprint | DevOps & Reliability Engineer |
| `uptime.down` alert (`/up` red for over two minutes) | [Scheduled `/up` prober: `uptime.down`](runbook-alerts.md#scheduled-up-prober-uptimedown) | Read status in alert; the prober has no corresponding app critical-log line; status zero means transport/timeout, not proof of a database failure; status 200 with missing or wrong `x-two-origin` means `/up` was not served by two-web-next (check DNS and routes), 3xx means a redirect; identify which Tail Worker sent the page (`two-web-next-alerts` vs `two-web-next-alerts-production`) or which webhook channel received it to verify staging vs production target first, then `curl -sS -D - -o /dev/null --max-time 10 https://next.togetherweown.com/up` for staging or apex for production and check `x-two-origin: two-web-next` | DevOps & Reliability Engineer |
| `queue.failing` or failed-history growth (terminal bot failures, dead-letter backlog) | [Queue containment, drain and failed-job replay](#queue-containment-drain-and-failed-job-replay) | Choose environment first (no silent default): staging `npx wrangler queues info two-sync-event` and `two-internal-action`, production `two-web-next-production-sync-event` and `two-web-next-production-internal-action` (transport metadata only); read the environment's `/up` queue envelope; do not purge or replay | DevOps & Reliability Engineer |
| Sign-in or join failing (`/auth/discord/callback`, `/join/discord`, `/join/callback`, `/auth/qa/:identity`) | [Neon / Hyperdrive outage behavior](#neon--hyperdrive-outage-behavior) | `GET /up` readiness first; `GET /robots.txt` proves Worker startup only; on an auth failure stop and do not try another credential | DevOps & Reliability Engineer; through the Director to CISO if member data may have leaked |
| Events page error state (`/events`, `/events.rss`, `/events.ics`, `/e/:key`) | [Neon / Hyperdrive outage behavior](#neon--hyperdrive-outage-behavior) | `GET /up` plus `ready_wait_severity` and `oldest_ready_wait_age_seconds`; filter `http.request` by route and status in Observability per [runbook-logs.md](runbook-logs.md) | DevOps & Reliability Engineer |
| Discord rate limiting (sync backoff, `rate_limited` bot sync refusal) | [Queue containment, drain and failed-job replay](#queue-containment-drain-and-failed-job-replay) | `GET /up` queue envelope plus `sync_retry_code` per [runbook-alerts.md](runbook-alerts.md); `rate_limited` is a retryable bot refusal under backoff, not a database outage; read the retry-cause table before touching delivery; do not purge or replay | DevOps & Reliability Engineer |
| Bad deploy: need the rollback pointer | [Deploy and record the rollback pointer](#deploy-and-record-the-rollback-pointer) | `npx wrangler deployments status --name two-web-next --json` and `GET /up` `revision.version_id`; `wrangler deployments` wins on disagreement; do not roll back from this table | DevOps & Reliability Engineer; Director of Engineering for the rollback decision |
| Database or Hyperdrive outage (configured DB unreachable, private 500/503 per the route table) | [Neon / Hyperdrive outage behavior](#neon--hyperdrive-outage-behavior) | `GET /up`, which measures the selected `DATABASE_URL` else `DB.connectionString`; never substitute another backend or credential | Director of Engineering and the authorized custodian; through the Director to CISO if a leak is suspected |
| Backup and restore (verify archives, plan recovery) | [Backups and restore drill](#backups-and-restore-drill) | Local `bash ci/db-backup-selftest.sh` (no secrets, no network) first; remote `BACKUP_BUCKET=two-web-next-backups BACKUP_JURISDICTION=eu BACKUP_PREFIX=neon WRANGLER_BIN= bash bin/db-backup.sh check staging` re-downloads every manifest archive locally, needs the Cloudflare API token and separate approval; keep dumps inside approved EU custody; never `rotate` or restore without separate approval | DevOps & Reliability Engineer; live-data recovery needs CEO approval via the Director and the authorized custodian |

Not an incident entry: [Final import and reconcile](#final-import-and-reconcile)
(historical cutover import record),
[Secret rotation pointer (procedure only)](#secret-rotation-pointer-procedure-only)
(no rotation here) and
[Quarterly moderator access review](#quarterly-moderator-access-review)
(scheduled quarterly review, not incident response) and
[security.txt expiry review and renewal](#securitytxt-expiry-review-and-renewal) and
[Enable game reviews on the catalog](#enable-game-reviews-on-the-catalog) and
[About edge cache](#about-edge-cache) (isolated qualification) and
[Deals edge cache](#deals-edge-cache) (isolated qualification)
are not incident entries; read those sections directly when that work is authorized.

## Safety and escalation

- **Read the incident/release authorization first.** Commands labelled remote
  mutate the deployed service; none is a test or an instruction to execute now.
  Respect existing deployment, receiver/HMAC and isolation holds. A green
  workflow or an always-200 endpoint does not release them.
- Never test, probe or verify database behavior against staging or production
  databases. Full database verification uses a fresh, run-owned disposable
  database (`two_web_next_tog<digits>`) on `agent-testdb` with the migrated
  schema; follow the canonical setup in
  [README Database and migrations](../README.md#database-and-migrations).
  Fixture-only `npm run check:offline` and focused isolated-schema tests remain
  allowed without the full database; CI uses its disposable Postgres service.
  Do not send synthetic writes or authenticated smoke actions to live services
  as a substitute for those tests.
- On an authentication/ownership/permission failure, **stop**. Do not try a
  credential from another environment, print a URL/password, change identity,
  or bypass a failed check. Use the authorized broker/provisioning principal.
- DevOps & Reliability Engineer owns containment, release/rollback timing and
  incident evidence. Escalate technical decisions or missing implementation to
  the **Director of Engineering**; CI baselines belong to QA & Release Engineer.
  Security/access or suspected leaked member data go through the Director to
  CISO. The CEO consolidates owner-reserved credential rotation/deletion, new
  spend and irreversible data recovery approvals. Do not route ordinary tool
  gaps to the owner or file a second `Operator:` card for the same host step.
- Record UTC time, exact commit and Worker version IDs, affected route/job,
  redacted error class, action and rollback pointer on the incident card. Keep
  logs/dumps private; never attach member-data archives or secret-bearing logs
  to an issue. Follow [SECURITY.md](../SECURITY.md) for private disclosure.

All commands run from this repository root in Bash, with Node 24 and the
lockfile-installed Wrangler. Database drill commands
also need PostgreSQL client tools compatible with the server, Python 3 and `psql`.
Remote batches use fail-fast subshells: a failed command stops that batch without
changing the caller's shell options. Stop the incident workflow on failure;
do not continue by pasting a later block.

Database commands clear inherited `PGHOSTADDR`, `PGSERVICE`, `PGSERVICEFILE`
and `PGOPTIONS`; a host address can redirect the connection, and service settings
override environment defaults. `PGPASSFILE=/dev/null` prevents fallback to a
saved credential. See PostgreSQL's [environment variables](https://www.postgresql.org/docs/17/libpq-envars.html)
and [service precedence](https://www.postgresql.org/docs/17/libpq-pgservice.html).
Install development tools even when the shell defaults to production mode:

```bash
(
  set -euo pipefail
  npm ci --include=dev
  # Fixture-only check: limited evidence, not database acceptance.
  npm run check:offline
)
```

`check:offline` runs typecheck, config checks, fixture Vitest tests, a11y policy
self-tests, cutover self-tests and smoke self-tests. It unsets `DATABASE_URL`,
`AUDIT_IMPORT_TEST_DATABASE_URL`, `W1_AGENT_TESTDB`, all
`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_*` variables and `PG*` settings
for every child. Conditional SQL suites then skip, including the fixed
agent-testdb control in `test/staging-fixed-agent-testdb.test.ts` enabled solely
by `W1_AGENT_TESTDB=1`. `test/review-p1-verify.test.ts` gates its live-DB proofs
behind the same skip and keeps its P1-3 refusal proofs offline, so Vitest runs
without exclusions. The command accepts no extra arguments, and
reports success as **limited evidence**, not a substitute for exact-head CI with
service-container DB coverage. Appending flags to the full shell-chain `check`
script sends them to its final cutover command, not the earlier Vitest command.

Full database verification must use a fresh, run-owned `two_web_next_tog<digits>`
database on `agent-testdb` with the migrated schema, never the shared
`two_web_next` database nor a live service; follow the canonical setup in
[README Database and migrations](../README.md#database-and-migrations).
Fixture-only `npm run check:offline` is limited evidence, not database
acceptance, and focused isolated-schema tests remain allowed. Required CI runs
the complete suite on its disposable Postgres service.

## A moderator lost their role

Moderator status is stored on each session at sign-in and read live from that row. A live session also re-derives its member/moderator flags from Discord: once the stored flags are five minutes old, the next authorizing request refreshes them first, so a removed role stops working on its own within minutes (a failed recheck — an inconclusive Discord lookup, or a session-store failure before the lookup — keeps the stored flags until a later refresh or the session's 24-hour lineage cap). When rechecks are succeeding, worst case the demotion can take close to two five-minute cadences plus the short predecessor grace: a refresh already in flight when the role was removed can read the pre-demotion state, restamp the cadence, and leave the removed role working until the next refresh. When revoking access mid-incident, do not wait for the cadence — use `bin/revoke-sessions.mjs` below for immediacy. First confirm the Discord moderator role has been removed. If the moderator stops visiting pages, the idle session expires within two hours (120 minutes after its last session-refreshing page view); normal browsing can rotate and extend that window. Run this command for immediate invalidation — during an incident, or while Discord lookups are unavailable; it does not depend on the member signing out. Use a dry-run first, verify the active-session count, then apply. It revokes only unexpired, not-yet-revoked sessions for that member.

```sh
node --import ./bin/ts-hook.mjs bin/revoke-sessions.mjs --discord-id=<snowflake> --target staging
node --import ./bin/ts-hook.mjs bin/revoke-sessions.mjs --discord-id=<snowflake> --target staging --apply
```

The commands above target staging; first confirm `DATABASE_URL` is the authorized staging database. For an authorized production incident, confirm the production database and replace `--target staging` with `--target production` in both commands. `DATABASE_URL` is supplied through the environment only. Remote non-production URLs require `--target staging` or `--target production`; production-looking URLs require exactly `--target production` and refuse `--target staging`, even on a local host. Local hosts otherwise need no target. The flag is an operator assertion, not environment discovery; do not use the production assertion for a staging operation. Do not add a URL to command arguments or paste it into logs. Accepted form is `postgres://USER:PASSWORD@HOST:5432/DATABASE?sslmode=verify-full` (`sslrootcert=system` is accepted as an alias for `verify-full`); no other query parameters are accepted, so a console URL with extra parameters or `sslmode=require` is refused as missing or invalid until it is reduced to that form. Both destructive operator CLIs (`revoke-sessions` and `erase-member`) enforce this same TLS floor through one shared core, `bin/operator-db-core.mjs`: the override refusal, the verify-full requirement, and the throwing client are identical in both. The output is one JSON line carrying `mode`, `counts`, `passes`, and `stampsPerPass`: `passes` is the number of revocation-chase passes executed and `stampsPerPass` the sessions each pass stamped, in order. A dry-run reports `passes: 0` with an empty list because no chase ran. See [moderator admin guide](moderator-admin-guide.md#a-moderator-lost-their-role).

Bounded waits: the command sets its own session `statement_timeout` (10s) and `lock_timeout` (5s) on its single connection only; global database policy is unchanged. If a target row or table is locked, the run fails bounded with exit 1 and a redacted count-only error; the transaction rolls back, so a timed-out run revokes nothing and the target sessions remain active. A lock timeout (SQLSTATE 55P03) carries a distinct retry hint instead of the generic failure text. Verify with a dry-run to read the active-session count, then retry (re-run) the apply once the lock clears. If timeouts repeat, escalate to the DevOps & Reliability Engineer with the redacted error and the dry-run count; do not retry in a loop and do not revoke by another path.

## Still signed in elsewhere after a fresh sign-in

**Symptom.** A member signs in again — a new browser, device or browser profile — but an older browser still shows them signed in, including a shared terminal they used earlier. The same incident can appear in the logs as the warning line `prior session sweep failed`.

**What it means.** A fresh sign-in first creates the new session, then revokes every other live session for that member, so normally only the newest session survives (`revokeUserSessions` in [src/sessions.ts](../src/sessions.ts), called from [src/http/session.ts](../src/http/session.ts)). That revocation sweep is deliberately fail-open: if it fails, the sign-in still succeeds and the new session works — a sweep failure must never turn into a failed sign-in — but the older sessions were not revoked by that sign-in. The warning line carries only `request_id` and the exception class, never a Discord ID (see [the log contract](runbook-logs.md#privacy-and-boundaries)); correlate it by `request_id`, and treat repeated lines as session-store or database trouble to escalate to the DevOps & Reliability Engineer.

**What to tell the member.** Their new sign-in worked, and nothing about it is broken. Normally a fresh sign-in signs out their older sessions; this time that cleanup did not run, so an older browser can stay signed in until it has been idle for 120 minutes after its last session-refreshing page view (normal browsing there can extend that window). Signing in again from a device they control reruns the sweep and usually ends the older sessions.

**If an older session must end now** — the terminal is shared, lost or not under the member's control, or the member is a moderator who lost the Discord role — revoke the member's sessions with the command in [A moderator lost their role](#a-moderator-lost-their-role) (dry-run first, verify the active-session count, then apply; the same procedure is in the [moderator admin guide](moderator-admin-guide.md#a-moderator-lost-their-role)). That command revokes every active session for the member, including the new one, so tell the member to sign in again afterwards; that fresh sign-in then leaves only the newest session.

## Quarterly moderator access review

- Cadence: quarterly. Cadence ownership is a CTO/COO call; this section does not change it.
- Owner: Director of Engineering, with security/access decisions through the CISO (see [Safety and escalation](#safety-and-escalation)).
- Scope: the full Discord-moderator set against the live app-moderator set, plus every person confirmed to have lost the Discord moderator role since the last review. First confirm the Discord moderator role has been removed, as in [A moderator lost their role](#a-moderator-lost-their-role).
- Procedure: audit first, then revoke, then re-audit until clean:
  1. Run the read-only role audit. It compares ID lists the operator supplies; it opens no database, calls no network, and reads no tokens or secrets. Build the two inputs with the read-only queries in the [standing moderator role audit procedure](cutover-check.md#moderator-role-audit-w16-pre-flip) (the pre-flip rehearsal schedule is kept as history there). Keep variable names in notes, never values; treat ID files as member data, keep them out of the repo, and delete them after the run.

     ```sh
     npm run audit:moderator-roles -- --discord-file=discord-moderators.json --app-file=app-moderators.json
     npm run audit:moderator-roles -- --discord-ids=<csv> --app-ids=<csv> --json
     ```

     Each side needs exactly one source (`--*-file` or `--*-ids`, not both). Files hold a JSON array of Discord user IDs or newline/comma separated IDs. Exit 0 = sets match (empty-safe: no moderators on either side is a clean pass), 1 = drift, 2 = usage or malformed input. The report shows at most 20 IDs per side with exact counts; the rest is `…and N more`.
  2. On drift: `discord-only` IDs hold the Discord role but have no live app session carrying the moderator flag. They carry no excess privilege; they gain the panel at next login (login recomputes the flag, and a live member session re-derives it within five minutes). Record the count as information. `app-only` IDs carry the flag in a live session without the Discord role. An active session drops the flag at its next five-minute role recheck; revoke each with the command below anyway for immediate effect and to cover idle sessions (dry-run first, verify the active-session count, then apply).
  3. For each such Discord snowflake, dry-run first, verify the active-session count, then apply:

     ```sh
     node --import ./bin/ts-hook.mjs bin/revoke-sessions.mjs --discord-id=<snowflake> --target staging
     node --import ./bin/ts-hook.mjs bin/revoke-sessions.mjs --discord-id=<snowflake> --target staging --apply
     ```

     These commands target staging. Confirm the authorized database first; for a production review, replace `--target staging` with `--target production` in both commands. `DATABASE_URL` is supplied through the environment only, as in the procedure above.
  4. Re-run the audit until `app-only` is 0 before closing the review. `discord-only` does not block close: the app set sees live sessions only (120-minute sliding TTL), so it includes every moderator not signed in at audit time. When a moderator is unavailable, record the `discord-only` count and close on `app-only` = 0. A clean audit is one receipt, not permission to change cadence or scope.
- Evidence of completion: a dated review record with the review date (UTC), the reviewer/operator, the audit counts (`discord`, `app`, `discord-only`, `app-only`), the revoke dry-run/apply counts, and confirmation that Discord role removal was verified before revocation. Record counts only; keep member identifiers, ID-file contents, database URLs, tokens, and secrets out of docs, logs, and the record. The command output is counts with bounded ID lists; do not paste the lists into the record.

## security.txt expiry review and renewal

**Owner:** the CISO owns the disclosure-channel review and its dated renewal
record; a repository maintainer implements the expiry-only PR, and the authorized
release operator owns deployment and publication evidence. This is maintenance of
`/.well-known/security.txt`, not permission to change reporting channels.
[RFC 9116 §5.3](https://www.rfc-editor.org/rfc/rfc9116.html#section-5.3) warns that
stale contacts can lose reports or send vulnerabilities to third parties.

**Trigger:** start the review **at least 90 days before** `SECURITY_TXT_EXPIRES`.
The current pin is `2027-10-01T00:00:00Z`, so the latest review start is
**`2027-07-03T00:00:00Z`** (90 × 24 hours earlier). The CISO keeps a dated reminder
for that deadline and replaces it after every renewal; this procedure does not
install an automated reminder. Review immediately if a listed destination stops
working or its ownership changes, or if the deadline has already passed. The
real-clock expiry test is a last-resort failure at expiry, not a 90-day warning.

1. Read [`src/security-txt.ts`](../src/security-txt.ts), the independent
   `PINNED_EXPIRES` in [`test/security-txt.test.ts`](../test/security-txt.test.ts),
   and [SECURITY.md](../SECURITY.md). Confirm with an authorized repository
   maintainer that private vulnerability reporting remains enabled and monitored,
   and that the existing `Contact` and `Policy` URLs are accessible, controlled by
   the organization, and still match the policy. View Security → Report a
   vulnerability while signed in; do not submit a dummy report. Keep vulnerability
   details, credentials and member data out of the renewal record.
2. Record the review date, reviewer, channel checks and proposed new expiry.
   **Any Contact or Policy URL change needs a separate, recorded CISO decision
   before implementation; it must not ride along in the expiry-only PR.** An
   unavailable or unverified reporting channel blocks routine renewal; escalate
   it to the CISO rather than extending the date to hide stale contact data.
3. Choose a fixed RFC 3339 UTC timestamp (`YYYY-MM-DDTHH:mm:ssZ`, no fractional
   seconds) in the future, later than the current pin and less than one year
   after the review, allowing time to deploy before the old expiry. [RFC 9116 §2.5.5](https://www.rfc-editor.org/rfc/rfc9116.html#section-2.5.5)
   recommends a horizon shorter than a year. Update `SECURITY_TXT_EXPIRES`,
   `PINNED_EXPIRES`, and `SMOKE_SECURITY_TXT_EXPIRES` in [`bin/smoke.mjs`](../bin/smoke.mjs)
   together, and move the outgoing pin into `SMOKE_SECURITY_TXT_PREVIOUS_EXPIRES`
   (dropping values older than one renewal): the rollback smoke runs HEAD's
   checker against the rolled-back Worker, so without the outgoing pin a
   post-renewal rollback fails although the rollback worked. The hardcoded
   `Expires` in the `ci/gradual-promote-gate-acceptance.test.mjs` stub and the
   `ci/gradual-promote-proof/fixture.mjs` Worker move to the new pin in the same
   PR. Retain the real-clock future/less-than-one-year assertions and fixed-date
   behavior. Never replace the pin with a rolling clock or disable the test to
   clear an expired date. Update the current pin and 90-day trigger above in the
   same PR. Leave contacts, policy URL, route and headers unchanged.
4. Follow [the PR contract](../CONTRIBUTING.md). Run the fixture-only test, the
   smoke suite, and the link check below; record the results and verify the two
   dates above against the source pin and `expiry - 90 × 24 hours` in UTC.
   The [required checks](operations/03_release.md#production-release-gate)
   must pass on the exact head before the PR merges. No database is needed:

   ```sh
   env -u DATABASE_URL -u CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_DB npx --no-install vitest run test/security-txt.test.ts
   npm run test:smoke
   node --test ci/gradual-promote-gate-acceptance.test.mjs ci/gradual-promote-proof/proof.test.mjs
   node ci/check-script-paths.mjs
   ```
5. Use the existing [release flow](operations/03_release.md) and
   [deployment procedure](#deploy-and-record-the-rollback-pointer), preserving
   the approved artifact, staging evidence, production gates and rollback pointer.
   A merged PR alone does not renew the published file. After staging deployment,
   then after the authorized production promotion, fetch the public file for the
   corresponding target (read-only publication checks, not database tests):

   ```sh
   # After staging deployment only:
   curl --fail --silent --show-error --max-time 10 --dump-header - https://next.togetherweown.com/.well-known/security.txt
   # After authorized production promotion only:
   curl --fail --silent --show-error --max-time 10 --dump-header - https://togetherweown.com/.well-known/security.txt
   ```

   Inspect the printed status line, headers and body; curl exit 0 alone is not
   acceptance. Require HTTP 200 without redirect, `Content-Type: text/plain; charset=utf-8`,
   exactly one `Expires` equal to the reviewed pin and still in the future, the
   unchanged approved `Contact` and `Policy`, and `Canonical` matching that
   target's HTTPS URL. Keep `Cache-Control: public, max-age=3600`; a cached old
   response can persist for up to an hour. Recheck after that window rather than
   weakening cache/header behavior or declaring success from source alone.
6. Close the renewal record only with the PR/merged SHA, deployment workflow and
   Worker version evidence (release/deployment metadata, not production `/up`),
   UTC fetch times, observed `Expires` for both targets, and the next review
   deadline/reminder. If publication still differs or expiry
   is reached, keep the renewal open and route deployment failures to the release
   operator and stale disclosure data to the CISO. Do not bypass failed gates or
   silently extend an unreviewed file. Use the existing rollback procedure if
   needed, but an expired rollback version is not a successful renewal.

## Deploy and record the rollback pointer

> **After a secret leak**, [recover the rotation](#recover-a-failed-rotation-after-a-leak)
> before using these steps. Do not cancel an active promotion or restore a version with the leaked value.

A merge to `main` changes nothing in production. A maintainer
[starts a deploy](operations/03_release.md) of the head of `main`: the
[Deploy production](../.github/workflows/deploy-production.yml) workflow runs
[`scripts/deploy.sh`](../scripts/deploy.sh) on the `production` Environment, which
admits only `production-*` tags, no branch, and has no reviewers or wait timer. The run stops before anything
changes unless its commit is the head of `main` with a green `Check`. It posts a `deploy / production` commit status, and has 15
minutes. The `two-web-next-production` group runs one at a time and keeps up to 100
waiting runs. They start in the order they began to wait for the lock, which can
differ from dispatch order. A waiting deploy stops when `main` has moved on by its turn. GitHub cancels a run that arrives when 100 are
already waiting. If an older commit deployed last, see **Retry or redeploy** below.

What a run does, in order: builds the Kit Worker and the minified assets, checks
Worker secret names and the moderator config, uploads web and Jobs versions without
changing traffic, checks recovery and the fallback, applies migrations
([Neon web schema migrations](#neon-web-schema-migrations-separate-operator-action)),
requires at 0% traffic that the [bot withholds its boards](#leaderboard-gate),
promotes `two-web-next-production` 5% → 50% → 100% with a smoke check and a live error-rate check
at every step, then deploys the alert Tail Worker and the Jobs Worker. If a promotion
step or check fails, the script tries to restore the version that was live before. That
can fail and leave traffic split or the new version live. A Tail or Jobs failure comes
after the promotion, so the script does not roll back and the new web version stays live.
`web/wrangler.production.jsonc` is the source contract: the upload carries its
config except the live product flags (`DEALS_*` and a few
others, see [`ci/production-kit-config.mjs`](../ci/production-kit-config.mjs)), which
stay as the live Worker has them. Change those in Cloudflare, except
`GAMES_INDEX_ENABLED` and `GAMES_FILTERS_ENABLED`, which the source contract owns.

To turn off either flag, set it to `"false"` in both `web/wrangler.production.jsonc` and
`env.production` in `wrangler.jsonc`, then merge and deploy. Do not revert the change that made the
flag source-owned or delete its line: the upload would then omit the flag and inherit
the live `true`.

**Retry or redeploy.** After a failed, cancelled or lost run, or when an older commit is
live, first [clear the production queue](#clear-the-production-queue-before-recovery) and
[verify the recovery](#verify-the-recovery). An older live commit can be a deliberate
rollback. Then, only if `main` is known to be good and no recovery hold is in place,
[tag the head of `main`](operations/03_release.md) and dispatch `Deploy production` on
that tag with `operation=deploy`. If `main` still has the
bad commit, merge the fix or the revert instead, then deploy that. Do not rerun the old
run: it keeps its own commit, and stops when `main` has moved on. The same steps redeploy `main` after
a Cloudflare secret or variable change, under the same two conditions.

**Preview a PR.** Label a same-repository PR `preview` and the
[Deploy preview](../.github/workflows/preview.yml) workflow deploys it as
`ts-two-web-next-pr<n>` on workers.dev and comments the URL; every push redeploys.
It is the staging Kit app on the staging database, never migrates, and Discord
sign-in does not work there. Removing the label, or closing the PR, deletes the
Worker ([cleanup](../.github/workflows/preview-cleanup.yml), with a daily retry).
Staging (`two-web-next`, `next.togetherweown.com`) no longer deploys on its own.

**Rollback pointer.** Capture the current deployment and its **version ID** (not
its deployment ID) before you judge a deploy. These are remote metadata reads, not
database probes; approved Cloudflare credentials must already be injected, never
supplied on argv:

```bash
(
  set -euo pipefail
  npx --no-install wrangler deployments list --name two-web-next-production --json
  npx --no-install wrangler deployments status --name two-web-next-production --json
)
```

`GET /up` on the apex carries `revision: { version_id, commit }`; `version_id` is
the value `wrangler rollback` takes and `commit` is the SHA the deploy tagged that
version with. The deploy log names the version it replaces, as `<previous>` in
`promoting <new> over <previous>`. If `/up` and `wrangler deployments` ever disagree, `wrangler
deployments` wins. `GET /version` answers `{ "sha", "deployedAt" }` without the
readiness envelope ([src/version.ts](../src/version.ts)); after a rollback both
describe the older version. Record the production app `revision.version_id` and
`revision.commit` separately from the Tail Worker version. Check the apex the same
way after a deploy with `node bin/version-check.mjs https://togetherweown.com <sha>`,
and probe it with `node bin/smoke.mjs https://togetherweown.com --allow-indexable`
(the deploy runs both).

**Trusted prior version.** Use the version ID you recorded before the deploy, when it
served alone at 100% and was healthy. If you have no record, take `<previous>` from the
`promoting <new> over <previous>` line of the deploy that caused the trouble, and prove it:

1. Run `npx --no-install wrangler versions view <previous> --name two-web-next-production
   --json`. The `workers/tag` annotation is `<commit>-<run-id>-<attempt>` of the deploy that
   made the version.
2. That run attempt must have concluded `success`, and its log must have
   `two-web-next-production serves <previous> at 100%`.
3. Nobody has reported that version as bad.

A place in the deployments list, or a share of a split, does not prove that a version is
good. If a step fails, for example because a settings change made the version and it has
no such tag, the target is unknown. Keep the hold and escalate. Do not guess.

**Bad deploy.** First [clear the production queue](#clear-the-production-queue-before-recovery):
a deploy that is running or waiting can replace the version you restore. To stop
traffic on a bad version at once, run `scripts/rollback.sh production web <version-id>` with the pointer above, then
[verify the recovery](#verify-the-recovery). To fix forward, with or without a rollback,
first [check the live version](#check-the-live-version), then merge a fix or a revert
and start a deploy. Migrations are expand-only, so the older version keeps working against the
newer schema.

### Clear the production queue before recovery

> **After a secret leak**, [recover the rotation](#recover-a-failed-rotation-after-a-leak)
> before using these steps. Do not cancel an active promotion or restore a version with the leaked value.

Do this before a manual rollback, before you rely on a privacy detach and before you
merge an urgent fix. A run that is still waiting starts after your recovery and can
undo it: a deploy puts its own commit live, and an attach restores the `/privacy` route.

`Deploy production` runs share the `two-web-next-production` lock. A manual
`scripts/rollback.sh` runs outside it, so the lock neither delays the rollback nor
protects it from the next run. The traffic gate stops older release requests after a
recorded rollback. Still clear the queue for privacy operations and new requests.
A `Read migration ledger` run takes the same lock for a minute or two. It applies
nothing, and the list below does not show it.

1. **Hold new runs.** Ask everyone to pause merges to `main`, manual dispatches and
   reruns of old runs. Keep this hold until [the recovery is
   verified](#verify-the-recovery). `PRODUCTION_HOLD_UNTIL` blocks an attach. It does
   not block a deploy.
2. **List the runs.** Set `since` to a UTC time before the trouble started:

   ```bash
   export since=<YYYY-MM-DDTHH:MM:SSZ>
   gh api --paginate \
     "repos/TogetherWeOwn/two-web-next/actions/workflows/deploy-production.yml/runs?per_page=100" \
     --jq '.workflow_runs[] | select(.status != "completed" or .updated_at >= env.since)
       | [.id, .run_attempt, .status, .conclusion, .event, .head_sha, .updated_at] | @tsv'
   ```

   This reads every page, because a rerun keeps the place of its first attempt and can be
   far down the list. It also shows runs that finished since `since`. If the command fails,
   the list is incomplete, so run it again. Note each run ID and attempt, and what you did
   about it.

   `pending` runs are waiting for the lock. A `queued` or `in_progress` run holds it.
   A run can be a deploy, an attach or a detach, and the list does not say which. Ask the person who started it. If
   nobody can tell you, treat it as both a deploy and an attach.
3. **Cancel the conflicting waiting runs first,** with `gh run cancel <run-id>`. If you
   cancel the active run first, the next one starts.
   - Before a rollback or an urgent fix, cancel every waiting deploy and attach. The next
     deploy from `main` includes the commits of the deploys you cancelled.
   - Before you rely on a detach, cancel every waiting attach. A waiting deploy does not
     change the route.
   - Keep a detach you need. If you cancel one by mistake, dispatch it again.
4. **Deal with the active run.** If you only need a detach, leave an active deploy alone:
   the detach waits for it. Before a rollback or an urgent fix, open the run's log and
   find how far it got:

   | Active run | What to do |
   | --- | --- |
   | Deploy, `Deploy production` step not started | Cancel it. The step can still start before the cancel takes effect. |
   | Deploy, step started, no `Post-check: zero pending web migrations.` line yet | Do not cancel. A migration can start or be committing. Web traffic has not moved yet. Wait for the post-check line, then cancel. |
   | Deploy, after the post-check line and before `two-web-next-production serves <version> at 100%` | Cancel it. After `promoting <new> over <previous>`, traffic can stay split between those two versions. Do not rely on the script's own rollback after a cancel. [Check the live version](#check-the-live-version), even if you do not plan a rollback. |
   | Deploy, after `two-web-next-production serves <version> at 100%` | Let it finish. It no longer changes the web version, only the Tail and Jobs Workers. |
   | Attach | Cancel it and let its detach step finish, or let the run finish. Then dispatch a [detach](#privacy-document-edge-route). |
   | Detach | Let it finish. |

   Do not force-cancel. That skips the cleanup of an attach.
5. **Wait until every cancelled run is `completed`.** A cancel is a request. A waiting
   run can start, and a running one can go further, before it takes effect.
6. **List the runs again,** with the same `since`, right before you act. If a run or an
   attempt is not in your notes, go back to step 3, even if it is already `completed`.
   Before a rollback, no run may be left unfinished, except a deploy past the 100% line.

You can roll back the Worker now. The next check does not have to delay it.

#### Check what each stopped run did

Do this before you end the hold. Check every run in your list that could be a deploy and
was cancelled, failed or lost, including runs that were waiting and manual runs of
unknown type. What you saw before the cancel is not evidence. Once the run is `completed`, read its last attempt, and any
earlier attempt that ran since `since`:

```bash
gh run view <run-id> --attempt <attempt> --json status,conclusion,attempt,jobs
gh run view <run-id> --attempt <attempt> --log
```

Use the first row that matches:

| Final evidence | Migration |
| --- | --- |
| `jobs` is empty, or the `Deploy production` step is `skipped` | Never started. |
| The log has `Web migrations: production / apply` and, after it, `Post-check: zero pending web migrations.` | Transaction finished. This does not prove that the schema changed: `Pending: 0` after the apply line means that there was nothing to apply. |
| The log has `Web migrations: production / apply` and, after it, `Pending: 0`, but no post-check line | Nothing to apply. The ledger already had every migration of that commit. |
| The whole log is there, has no `Web migrations: production / apply` line, and the step ended by itself with `Process completed with exit code` | Stopped before apply. |
| Anything else: any other apply line without the post-check line, a step cancelled before the apply line, or a missing or incomplete job record or log | **Uncertain.** |

A step cancelled before the apply line is uncertain because a cancel stops the step's
shell, not the script. The script can go on to migrate after the log stops.

**Uncertain migration.** Keep the hold: no merge, rerun or manual deploy, during the
verification and after it, until an authorized operator has read the migration ledger.
[The ledger workflow](../.github/workflows/read-migration-ledger.yml) does that read and
applies nothing. Follow its steps and the stop rules in
[Migration rollback and recovery](#migration-rollback-and-recovery) and the
[shared production window](#shared-production-window-with-two-bot). You can still roll
back the Worker. That does not undo a migration, and the older version works with the
schema before or after an expand-only one.

#### Verify the recovery

> **After a secret leak**, [recover the rotation](#recover-a-failed-rotation-after-a-leak)
> before using these steps. Do not cancel an active promotion or restore a version with the leaked value.

1. **List the runs again** with the command above and the same `since`. If a run or an
   attempt is not in your notes, even a `completed` one, clear the queue and check
   everything again.
2. **[Check the live version](#check-the-live-version).** The only exception is a detach
   alone: you verify only the route, you did not roll back, you are not about to merge an
   urgent fix, and no deploy in your list was cancelled, failed or lost.
3. **After a detach, check the route:**

   ```bash
   node ci/privacy-edge-smoke.mjs detached
   npx --no-install wrangler deployments list --name two-web-privacy-edge-production --json
   ```

   The first must log `Privacy edge detached`. The second must fail with code `10007`,
   which means that the edge Worker does not exist. Run both: after a rollback to a
   release without `PrivacyEdge`, an attached route falls back to the apex and the first
   command passes anyway. Any other error from the second proves nothing.
4. **List the runs once more, then end the hold,** but only when nothing new is in the
   list, every check above passed, one known version serves 100% and no
   [stopped run](#check-what-each-stopped-run-did) is still uncertain. For a detach alone,
   as step 2 defines it, leave out only the 100% condition. All of them apply before you
   merge an urgent fix. While `main` still has the bad commit, any `deploy` puts it back,
   so the first merge must be the fix or the revert.

#### Check the live version

> **After a secret leak**, follow [leak recovery](#recover-a-failed-rotation-after-a-leak).
> The split-traffic rollback below would restore the leaked value.

Do this after a rollback, after any deploy that could have started was cancelled, failed
or lost, and before you merge an urgent fix, even if you did not roll back. First
[clear the queue](#clear-the-production-queue-before-recovery), so that no run changes the
version while you look.

```bash
npx --no-install wrangler deployments status --name two-web-next-production --json
```

| Live now | What to do |
| --- | --- |
| One version at 100%, and you know which one it is from your notes or a deploy log | Run the smoke below. If it passes, you do not need a rollback to fix forward. After a rollback, it must be the version you restored. |
| More than one version | Do not merge, rerun or deploy. Restore the [trusted prior version](#deploy-and-record-the-rollback-pointer) with `scripts/rollback.sh production web <version-id>`, then start this check again. |
| The command fails, the output is unclear, or you do not know the version or a trusted target | Keep the hold and escalate. Do not guess. |

Before migration, a deploy attempts recovery. If a split remains, it stops with
`refusing: latest production deployment is not a single-version 100% deployment`, so the
migration and promotion do not start.

```bash
node bin/smoke.mjs https://togetherweown.com --allow-indexable \
  --expected-version-id <version-id>
```

The smoke alone does not prove a single version: during a split, its request can reach
the version you expect. If it fails on a version you did not restore, restore the trusted
prior version. If it fails on the restored version, keep the hold and escalate. A version
from before the `/up` revision marker cannot pass with `--expected-version-id`, so run the
smoke without that flag and use the status output for the version.

This check does not end the ledger stop of an
[uncertain migration](#check-what-each-stopped-run-did).

### Events HTML edge cache

No workflow attaches or detaches this route.
[#3520](https://github.com/TogetherWeOwn/two-web-next/pull/3520) removed the operations
that did, one day after they reached `main`, and no workflow run had used them. The
gateway code and `edge/wrangler.events.jsonc` remain. Do not deploy that config: nothing
detaches the route again before the next app deploy.

The run history cannot rule out an attach by hand. To check, with approved Cloudflare
credentials already injected:

```bash
npx --no-install wrangler deployments list --name two-web-events-cache-production --json
```

Code `10007` means that the Worker does not exist, so the route is not attached. Any
other error proves nothing. If the command lists a deployment, look for the exact route
`togetherweown.com/events` on that Worker in Cloudflare. If the route is there, start no
production deploy, because each one changes the app version, and get authorization to
remove it.
Afterwards a signed-out `GET /events` must answer 200 without an `x-two-events-cache`
header.

### Privacy document edge route

The exact HTTPS `/privacy` route uses `two-web-privacy-edge-production` and
the serving Worker's `PrivacyEdge` entrypoint. Clean anonymous visitors get
the cached document while the route is attached. Without it, SvelteKit
answers the request from the same published policy source. The entrypoint
caches anonymous HTML by active Worker version for five minutes and returns
`x-two-privacy-cache: hit` or `miss` with `Cache-Control: private, no-store`.
Cookie, authorization, GPC, query and Markdown requests keep normal apex
route ownership.

The default `deploy` operation leaves the route alone.
After the reviewed release reaches 100%, tag the commit that production serves and
dispatch `deploy-production.yml` on that tag with `operation=privacy-edge-attach`.
The tag needs the same `GH_TOKEN` as [a deploy](operations/03_release.md). The workflow runs as it is in
the tagged commit. If production serves a commit from before the workflow took tags, deploy once first:
the old version skips the job.

```sh
tag=production-$(date -u +%Y%m%d-%H%M%S)
sha=$(curl -fsS https://togetherweown.com/up | jq -er .revision.commit)
gh api 'repos/{owner}/{repo}/git/refs' -f ref="refs/tags/$tag" -f sha="$sha"
gh workflow run deploy-production.yml --ref "$tag" -f operation=privacy-edge-attach
```

Attach and detach both stop when the tagged commit is not on `main`. It does not have to
be the head of `main`. This shares the production
lock and environment, skips migrations and app deployment, and publishes no
app deploy status. Attach requires `PRODUCTION_DEPLOY_ENABLED=true`, no active
or malformed hold, and a passing `Check` on the exact main push. It verifies
that the production environment has its own deployment rule when `PRODUCTION_AUTO_APPROVE`
is true and requires independent reviewers otherwise. Missing evidence stops
attachment. Leave the existing settings in place.
The latest deployment must have one version at 100%.
Its ID and the dispatch commit must match the apex `/up` revision.

The smoke compares the release policy version with Markdown, a warm Kit hit
and the bypass documents. It also checks the canonical and security headers.
A failed, timed-out or cancelled attach triggers detach. Nothing cleans up after
the runner is lost, or after a run is force-cancelled or cancelled during its
detach. In those cases dispatch a detach on a new tag of `main`. A release hold or a red
`Check` does not block it:

```sh
tag=production-$(date -u +%Y%m%d-%H%M%S)
gh api 'repos/{owner}/{repo}/git/refs' -f ref="refs/tags/$tag" -f sha="$(gh api 'repos/{owner}/{repo}/commits/main' --jq .sha)"
gh workflow run deploy-production.yml --ref "$tag" -f operation=privacy-edge-detach
```

Detach waits for the running production run and every run already waiting. A later
run does not cancel it. Each deploy ahead can take up to 15 minutes. If 100 runs are
already waiting, GitHub cancels the new detach before its job starts. Dispatch it
again when a place is free.

To confirm a detach, open its run. The **Detach the privacy route for rollback** step
must succeed and log `Privacy edge detached`. If the run was cancelled or that step
failed, the route can still be attached. Fix any logged error and dispatch detach
again. A repeat is safe.

A successful detach does not stop a later attach. An attach that waits behind the
detach puts the route back while the detach still shows success. Cancel every waiting
attach [before you rely on the detach](#clear-the-production-queue-before-recovery), and
[check the route](#verify-the-recovery) afterwards.

Detach restores normal route ownership for all requests, including clean
anonymous visits. Dispatch it, and verify it, before rolling the app back to a
release that predates `PrivacyEdge`. Detach removes only the privacy edge Worker and
confirms the published policy still renders on the apex. If Cloudflare reports
the Worker or route is already absent, detach logs that result and still runs
the document check. Other deletion errors stop the step.

### Leaderboard gate

Web versions from before `src/leaderboards/gate.ts` show members who hid
themselves in Discord, opted out of analytics or asked staff to hide them. The
gate is a small Worker, `two-web-leaderboard-gate-production`, that stays on
`togetherweown.com/leaderboards/members*` for good. It asks the app, and passes
the answer only if that answer itself says that every kind of hide was applied.
Anything else, including an error or no answer, becomes a private, uncached 503
that names nobody and keeps the viewer signed in. There is one exception, until the
bot's migration 0511: after each older answer the gate reads the bot's database, and
passes that answer on only while 0511 has not run there. So the commit of 0511 closes
the older boards of both services at once, and nothing in this site's database changes.
It reads the whole answer first, so nothing looked up after that commit gets out. An answer over 2 MiB, or one that breaks off is withheld, and so is one whose database read fails or names another server. It does not look at which
version is deployed, so an automatic rollback, `wrangler rollback`, a merged
revert and a split between two versions need no extra step. The board returns by
itself when a version that applies every hide answers.

`scripts/deploy.sh` attaches the gate and checks it on the public site before the
first migration and before any traffic moves. If that fails, the deploy stops
there with the old version still live. `scripts/leaderboard-gate.sh verify`
repeats the check at any time and changes nothing.

The deploy then puts the new version at 0% traffic, where only a request that names
it reaches it, and asks it for `/leaderboards/discord-sync`. The answer comes from this server's row in a
bot view that cannot exist before the bot's migration 0511. From that migration on, no
bot version, old or new, shows its boards without every hide. Without the answer the
deploy stops, tries to restore the old version and moves no visitor traffic to the new one. Every
deploy checks this, so one also stops while the bot's database cannot be read.

Read `x-leaderboard-gate` on `curl -sI https://togetherweown.com/leaderboards/members`:

| Value | Meaning |
| --- | --- |
| `passed` | The app vouched for this answer. It can still be the app's own 503 while hides are unknown. |
| `waiting` | The app cannot vouch, and the bot's migration 0511 has not run. The board is as it was before the rollout. |
| `withheld` | The app that answered cannot vouch, or before 0511 the gate cannot read the bot's database. Expected after a rollback. Roll forward. |
| absent | The gate is not in front. The board may show hidden members. Run `scripts/leaderboard-gate.sh attach` from a checkout of `main`, and do not merge the bot until `verify` passes. |

Never delete the gate Worker or its route. When another kind of hide is added,
change the value in `src/leaderboards/gate.ts` in the same change, so that versions
without it stay withheld.

First rollout: merge and deploy this website first (on a `production-*` tag). **That deploy stops on purpose** with "The
bot is not confirmed to withhold its leaderboards". The gate is then on and answers
`waiting`, the old website still serves everyone, and both services are as they were.
Merge and deploy the bot. Its 0511 closes the older boards of both in one commit. Let the
operator apply its views and role plan, then tag and start `Deploy production` again. There is no
deadline between these steps. Until the last one, every other deploy from `main` stops
at the same place, so a website fix needed in between has to revert this change first.
The gate stays on through that. Never move traffic to the new version by hand. Follow
"Leaderboard hides" in the two-bot-next runbook for the whole order, and for rolling
the bot back.

If a deploy fails, leave the gate on. Check which version serves first. When the
check or the promotion failed, the script tries to restore the old one; verify it rather
than assuming it succeeded. When the runner died,
two versions can still be deployed: put the old one back with `wrangler rollback`
before you deploy again. When the Tail or Jobs step failed, the new one stays live, and
its hides list may not run until the deploy passes.

The gate covers this board only. The bot asks `/leaderboards/discord-sync` before
every `/leaderboard` and `/rank`, and older website versions do not have it. While
one serves, also for part of the traffic, Discord's boards answer "unavailable"
and sending the list again does not help. They return when a version with that
route serves everyone.

Two other things make a leaderboard unavailable on purpose. The boards here stay
withheld until staff confirm that earlier support hides are recorded ("Confirm
support coverage" in the two-bot-next runbook). Discord's boards stay withheld while
`/leaderboards/discord-sync` answers `{"list":null}` or fails, which means a choice
saved here has not reached the bot. The next 10-minute run of the jobs Worker sends it.

### Shared production window with TWO bot

TWO web and TWO bot share the `two-production` database, but not their
Workers. Hold the shared production window with the bot owner only for steps
that change that database:

- schema or data migrations;
- backup, restore, PITR or branch operations;
- database role, grant or credential (secret) changes;
- database recovery.

A Worker-only release deploys independently. This covers a web Worker version
upload, promotion, rollback, or a Worker config, flag or secret change that
does not touch the database. It needs no shared window and does not wait for a
bot release. It still follows the
[production release gate](operations/03_release.md#production-release-gate), keeps
its own 30-minute health and error watch, and records one log line in the web
release log and one in the bot release log. A release that also applies a
migration holds the shared window for the migration step only.

### Timezone planner edge cache

No workflow attaches or detaches this route. #3527 removed
`deploy-timezone-planner-edge.yml`. The gateway code and
`edge/wrangler.timezone-planner.jsonc` remain.

### Neon web schema migrations (separate operator action)

Production migrations apply inside the production deploy: `scripts/deploy.sh`
runs `ci/db-migrate.mjs` `plan`, `apply` and `verify` before it uploads the new
Worker version, so a deploy of a `main` that adds a migration migrates production
with no further step. The apply is one locked transaction that records a
pre-migration PITR timestamp before DDL, then requires the exact canonical journal
prefix and zero pending migrations before it commits. Because the version still
serving traffic must keep working while the schema moves ahead, and a failed
deploy must roll back, migrations are expand-only: the `Migration safety` job in
`Check` refuses a drop or rename of a table or column and a `NOT NULL` column with
no default. Contract in a later release, after nothing reads the old shape, and
mark that migration with a `-- contract: <what stopped using it>` comment.

- Apply only this repo's web SQL, including the two grandfathered bootstraps. The
  selftest (`npm run db:migrate:selftest`) uses a disposable database.
- Provision `PRODUCTION_DATABASE_URL` and `PRODUCTION_MIGRATION_IDENTITY_SHA256`
  only on the `production` Environment, which admits only `production-*` tags. Production is
  PlanetScale Postgres on its own branch and host (direct
  `<id>.pg.psdb.cloud:5432` endpoint, never the pooled `6432` port). The runner
  pins each target's host and branch id in code, so a URL for the other target
  fails closed, and enforces certificate-verified TLS. The identity pin is the
  lowercase SHA-256 hex digest of the database name in UTF-8, one NUL byte, then
  the Postgres migrator role name in UTF-8, with no trailing newline; the run
  checks `current_database()`, `session_user` and `current_user` in the same
  transaction as each command and reports only match or refusal.
- `channel_binding` values are accepted and stripped before connecting:
  postgres.js does not implement SCRAM channel binding. This driver cannot satisfy
  a genuine channel-binding requirement; never weaken one to run migrations.
- Staging keeps its admission hold: `STAGING_MIGRATION_HOLD` must be exactly
  `false` to run a staging migration. Production has no hold.
- SQL hashes and timestamps must be an exact prefix of the release journal. Edited,
  gapped, foreign/bot or newer history fails closed; never delete or forge the
  ledger, use `drizzle-kit push`, or baseline existing tables automatically. Empty
  history with pre-existing tables needs owner coordination, not automatic replay.
- Deploys are serialized by the non-cancelling `two-web-next-production`
  concurrency group and migrations by a DB advisory lock. On a credential or
  permission error, **stop; never try another credential**. Driver errors are
  redacted on purpose; investigate with provider-side evidence. Do not cancel
  in-flight DDL casually.

After a deploy that migrated, watch web and bot health and errors. On a regression, first
[clear the queue](#clear-the-production-queue-before-recovery) and
[check the live version](#check-the-live-version): a failed promotion tries to restore the
previous Worker version, but that can fail too. Then fix forward by merging a fix or a
revert and starting a deploy. The schema stays expanded, so the older code keeps working.

### Read back the configured production database identity

The `db-production-identity.yml` workflow ([removed with the old setup layer](https://github.com/TogetherWeOwn/two-web-next/pull/3520); until it is replaced, run
its checks as a separately authorized operator step) checked the database and login behind `PRODUCTION_DATABASE_URL` on protected
`main`, in one read-only transaction on the pinned PlanetScale target with
verified TLS. The ledger, grants and readiness require separate evidence.

Before a live readback, verify the production Environment's `production-*` tag
rule, independent approval for the exact SHA and identity, and exclusive
credential custody. Hold the readback when any control is missing.
Set `PRODUCTION_DB_IDENTITY_SHA256` and `PRODUCTION_DB_IDENTITY_APPROVED_SHA`
only as production Environment secrets. Use the fingerprint format above
and the lowercase 40-character dispatch SHA. Keep the credential and pins
stable during the run and clear the approval SHA when it ends or is abandoned.
A refusal requires custodian investigation before another approved attempt.

### Repair production migrator permissions at the 1033 prefix

**The repair cannot run today.** [`ci/db-permissions-repair.mjs`](../ci/db-permissions-repair.mjs)
accepts only a ledger with exactly the 34 migrations through `1033`. Production deploys apply
the full journal, which runs past it, so `forward`, `undo` and `readback` all refuse. The
executor tool does not check the ledger, so do not run `provision` for this repair: it would
grant a role that the repair then cannot use. The steps below record how the repair was
designed to run.

The executor membership workflow (`db-repair-executor.yml`) was [removed with the old setup layer](https://github.com/TogetherWeOwn/two-web-next/pull/3520);
until it is replaced, apply its steps as a separately authorized operator action
with a separate provisioner that holds direct `ADMIN` on the migrator role.
It grants only `SET` and `INHERIT` to the approved `drizzle` schema owner and
revokes only that provisioner's edge. Membership affects the shared role catalog.

- `PRODUCTION_DB_EXECUTOR_APPROVED_SHA` pins the reviewed commit on protected `main`.
- `PRODUCTION_DB_EXECUTOR_DATABASE_URL` supplies the provisioner's direct credential.
- `PRODUCTION_DB_EXECUTOR_PLAN` holds the provisioner `identity` fingerprint,
  the schema owner's `executor` name and the approved `operation`.
- `PRODUCTION_DB_EXECUTOR_PLAN_SHA256` pins the exact plan bytes.

Rehearse provision, forward, undo and revoke together on the isolated restore.
Derive each target's repair pins after provisioning under its approved executor.
The snapshot hashes the membership row OID. Recreating the edge changes the
digest, so retain the same edge through the recovery window.
Keep the repair credential separate. If closing the connection fails after
transaction acknowledgement, the executor CLI exits `20` for confirmed
membership after `provision` or `21` for confirmed absence after `revoke`.
Treat other nonzero exits as unconfirmed. The protected workflow reports a
generic failure for every nonzero exit, so a failed run can leave the grant in place.

After that failure, stop writes and have the authorized operator check the
approved database, provisioner and executor in a read-only catalog transaction.
Compare the grantor and edge flags with the approved provisioner's single edge
(`ADMIN` false, `INHERIT` and `SET` true) and check effective `MEMBER`, `USAGE` and
`SET` rights. Expected absence means no direct edge and all three effective
rights false. Stop on an unexpected or inconclusive state. Preserve a confirmed
edge while recovery still needs it. Once recovery ends, use a separately approved
`revoke` and verify absence. Reconcile the readback before approving another
write. Keep automatic retries disabled for `provision`.

Use `restore-provision` in the same workflow to give a separate PlanetScale-managed recovery
login ADMIN on `two_web_app` and `two_web_migrate`. In the plan, `executor` names that
provider-managed recipient. The existing provisioner must hold direct ADMIN-only authority on
both roles. The two grants apply together with INHERIT and SET disabled. Use a
recipient with no members, no alternate ADMIN path, and no outstanding delegated
grants on those roles. This keeps the inverse complete and lets PlanetScale reset the
credential on a restored branch. Exercise that branch-only reset and fresh app and migrator
logins with a provider backup before admitting a dependent schema change. Use
`restore-revoke` with its separately approved plan to remove the two grants from the
original grantor. Resolve dependents before revoking.

Rehearse both directions of the permissions repair (`db-permissions-repair.yml`, [removed with the old setup layer](https://github.com/TogetherWeOwn/two-web-next/pull/3520)) under the production release gate with catalog `MAINTAIN`.
Use the approved executor login for every snapshot. Run `ci/db-permissions-repair-state.sql` read-only with `search_path = pg_catalog`. Use production Environment secrets.

- `PRODUCTION_DB_REPAIR_APPROVED_SHA` pins the reviewed commit on protected `main`.
- `PRODUCTION_DB_REPAIR_DATABASE_URL` supplies the direct scoped credential.
- `PRODUCTION_DB_REPAIR_PLAN` holds the `before` and `after` digests, `identity` fingerprint and `owners` in inventory order.
- `PRODUCTION_DB_REPAIR_PLAN_SHA256` pins the exact plan bytes.

Derive the `after` digest with
[`ci/db-permissions-repair-post-pin.sql`](../ci/db-permissions-repair-post-pin.sql).
Run it read-only under the approved executor and bind the projected POST
catalog as JSON text in parameter `$1`. It orders grantor and grantee names
with the same C collation as the snapshot query, including on databases with a
different default locale.

If `forward` or `undo` fails, is interrupted, or ends without a commit confirmation,
run the approved `readback` before approving another write. The workflow can
report a fixed failure phase and distinguish an unavailable snapshot lock from an
unavailable ledger or catalog lock. It suppresses raw driver output. If connection
cleanup fails after an acknowledged outcome, the workflow reports the close
failure and still fails the job. If `readback` cannot classify the state, stop
writes and compare a read-only catalog snapshot against both pins before
approving recovery.
Keep the executor authority and pins through the 30-minute watch and recovery window, then verify their removal.
Dispatch `forward` and `provision` at the approved protected `main` tip. If
`main` advances during recovery, keep the same approval SHA for `undo`,
`readback`, and `revoke`. Those operations use the approved ancestor only
when its workflow and revision selector match the dispatch revision.
Before merging a change to either file, close any open recovery window and
remove its admission pins. An existing pin cannot select its approved ancestor
through a changed workflow or revision selector.
Start new repairs from an approved revision that includes the selector.

When `main` advances after qualification, fetch the current protected tip.
From a local checkout, set `approved_sha` to the reviewed commit's public SHA
and compare it with the proposed dispatch SHA:

```sh
git fetch origin
node ci/diagnose-db-repair-revision.mjs "$approved_sha" "$(git rev-parse origin/main)"
```

The command checks ancestry and lists changed source paths. A forward refusal
with only unrelated paths means the exact dispatch SHA differs from the
approval pin. A changed or missing repair workflow or shared selector also
blocks the approved-ancestor undo. Even when the undo revision check matches, retain
the approved inverse, authority, live identity and writer drain checks.

Use the report to find migration, permissions or evidence-producer changes.
A successful comparison only confirms that the command could compare the two
commits. Exact CI, staging and isolation evidence, release approval and fresh
live checks remain required under the production release gate. Treat missing
or mismatched evidence as a stop. Qualify and obtain approval for a new exact
forward candidate if the dispatch SHA changed.

### Migration rollback and recovery

**Rollback:** a Worker rollback does not undo schema/data. SQL failure rolls back
the pending transaction, including ledger initialization on a fresh DB. Existing
history stays intact. On connection loss, do not infer commit success. For
production, do not replay apply to resolve an uncertain commit. Every deploy
applies migrations first, so stop merges, reruns and manual deploys too.

> **After a secret leak**, use this section only to settle the migration. Then go back to
> [leak recovery](#recover-a-failed-rotation-after-a-leak), and do not start `operation=deploy`.

**Read the ledger first.** This applies nothing. It runs only on a `production-*` tag whose
commit is on `main`, so it needs the same `GH_TOKEN` as [a deploy](operations/03_release.md):

1. [Clear the production queue](#clear-the-production-queue-before-recovery) and keep the
   hold. The read shares the deploy lock, so it waits for an active deploy and for every
   deploy that was queued before it. Those deploys apply migrations.
2. Keep the failed run's log, which holds the pre-migration PITR timestamp. Find the
   `Pending: <n> (<tags>)` line under `production / apply`, not the one under
   `production / plan`, and pick the tag:

   | Log of the failed run | Migration tag to read |
   |---|---|
   | `Pending: <n> (<tags>)` under `production / apply` | The last tag. An apply commits all its pending migrations or none, so that tag answers for all of them. |
   | `Pending: 0` under `production / apply` | None. The ledger already had every migration of that commit, so nothing was uncertain. Skip the read. |
   | No such line, or no log | The last migration of the run's commit: `git show <head-sha>:drizzle/meta/_journal.json \| jq -r '.entries[-1].tag'`. Here only `COMMITTED` settles the run. |

3. Give the head of `main` a new `production-` tag and start
   [the read](../.github/workflows/read-migration-ledger.yml) on it. The tag deploys nothing,
   and `main` may be red. An older commit can give `NOT A KNOWN PREFIX`, because its
   journal lacks newer migrations. `<migration-tag>` is the tag from step 2.

   ```sh
   ref=production-$(date -u +%Y%m%d-%H%M%S)
   gh api 'repos/{owner}/{repo}/git/refs' -f ref="refs/tags/$ref" -f sha="$(gh api 'repos/{owner}/{repo}/commits/main' --jq .sha)"
   gh workflow run read-migration-ledger.yml --ref "$ref" -f tag=<migration-tag>
   ```

   If the job is skipped or stops before `Read the ledger`, the ref is not such a tag or
   its commit is not on `main`. That says nothing about the migration.
4. Act on the `Ledger result` line:

| Result | Run | Meaning and next step |
|---|---|---|
| `COMMITTED` | green | The migrations are in. If no other run is uncertain, deploys can resume. The next apply skips these migrations. |
| `NOT COMMITTED`, and the log had the `Pending` line with tags | green | That apply ended and nothing from it is in. If no other run is uncertain, fix the cause, then deploy again. A new deploy applies the same migrations. |
| `NOT COMMITTED`, and the log had no such line | green | Not settled. The script may have outlived its run and can still start to migrate. Keep the hold and escalate to the authorized database operator. |
| `UNDECIDED` | red | A session held the migration lock during the read. Read again after it ends. If it stays, escalate. |
| `NOT A KNOWN PREFIX` | red | The ledger does not match the journal of the tagged commit. If that was not the head of `main`, read again on it. Do not deploy. Escalate, and reconcile it with the failed run's log. |
| `UNREADABLE`, or no result | red or skipped | You know nothing new. Do not deploy. Escalate if a second read fails too, or if the journal on `main` no longer has the tag. |

Do not change the identity pin, edit the ledger or replay to force a result.

For staging, re-plan and verify under the approved recovery procedure before retrying.
After a successful but harmful migration, prefer a reviewed forward repair.
If authorized PITR is required, pause writers and coordinate **both** consumers,
verify the recorded timestamp is eligible, and use the provider's documented
restore procedure (Neon branch restore or PlanetScale backup/restore). Restore can overwrite all databases on the branch and lose later
writes; retain the prior branch as required by that procedure. Reconcile bot,
queues and external side effects separately. Do not run an unreviewed down
migration or assume restoring the Worker restores the database.

**Staging:** no workflow deploys or migrates staging now. `scripts/deploy.sh` takes only a
commit and deploys production.

**Local/CI proof (no Neon/API calls):** `npm run db:migrate:selftest` uses only
`agent-testdb` (`agent_test`, empty password) or the Actions Postgres service.
It creates UUID-owned test databases, uses stub Environment URLs, and drops only
those databases in `finally`. CI supplies `MIGRATION_TEST_DATABASE_URL` for its
throwaway Postgres. It proves production refusal (including the actual workflow
shell gate), target/ref/URL isolation, read-only planning, fresh and partial
apply, Drizzle-ledger compatibility, repeat no-op, history drift/newer/gaps,
locking (including termination of only its own migration backend while a second
fixture connection takes the lock), transactional rollback of ledger setup,
PITR timestamp recording, error redaction, normalized driver options and hostile
ambient `PGPORT`. It never falls back to a remote URL; any non-test endpoint is
refused before connecting. For a human local run, fetch `origin/main` with enough
history to include the pinned readiness builds; the selftest checks their ancestry.

Sources: [GitHub Environment protection and secrets](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments),
[Drizzle migration semantics](https://orm.drizzle.team/docs/migrations),
[Drizzle PostgreSQL ledger format](https://github.com/drizzle-team/drizzle-orm/blob/main/drizzle-orm/src/pg-core/dialect.ts),
[postgres.js transactions](https://github.com/porsager/postgres#transactions),
[PostgreSQL advisory-lock lifetime](https://www.postgresql.org/docs/17/explicit-locking.html#ADVISORY-LOCKS),
[Neon branch restore and constraints](https://neon.com/docs/introduction/branch-restore).

### Worker rollback

Use the explicit known-good version recorded before the release. Do not accept
Wrangler's implicit previous-version default in a concurrent release incident.
Keep required resources/bindings in place; never delete a queue to roll back.

SvelteKit serves every endpoint. Retired route variables have no effect,
including values retained by `keep_vars`. Before retiring the switches, verify
that [#3730](https://github.com/TogetherWeOwn/two-web-next/pull/3730),
[#3731](https://github.com/TogetherWeOwn/two-web-next/pull/3731) and
[#3733](https://github.com/TogetherWeOwn/two-web-next/pull/3733) are live and
checked. Record the serving **Worker Version ID** for
`two-web-next-production`, its commit and the live checks in the release record.
Confirm that version is still restorable before replacing it. The deployment
ID and commit SHA cannot be used as the rollback target.

- [Cloudflare limits rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/#limits) to the 100 most recently published Worker versions. Once the recorded version falls outside that window, only the source revert below can restore that code.
- Set `GOOD_VERSION` to the recorded Worker Version ID. With the production account ID and a token scoped to Workers Scripts Read, run this [deployable versions check](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/versions/methods/list/) in Bash. Rely on that ID only if the command prints `true` and exits 0. `(set -o pipefail; curl -fsS -H @- "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID:?}/workers/scripts/two-web-next-production/versions?deployable=true" <<<"Authorization: Bearer ${CLOUDFLARE_API_TOKEN:?}" | jq -e --arg id "${GOOD_VERSION:?}" '.success == true and any(.result.items[:100][]; .id == $id)')`

To undo a routing change, restore the recorded good version from before
that change using the command below. Verify the serving version and repeat
the affected flows. For a source rollback, revert later Hono removal PRs one
at a time, newest to oldest, down to and including the affected PR and use
the normal release process. The admin and member misses changed in
[#3729](https://github.com/TogetherWeOwn/two-web-next/pull/3729) already
required a whole-version rollback or a source revert.

#### Production

> **After a secret leak**, [recover the rotation](#recover-a-failed-rotation-after-a-leak)
> before using these steps. Do not cancel an active promotion or restore a version with the leaked value.

The one-click `rollback-production.yml` workflow was
[removed with the old setup layer](https://github.com/TogetherWeOwn/two-web-next/pull/3520).
Its checks no longer run, so before you roll back:

1. [Clear the production queue](#clear-the-production-queue-before-recovery) (also summarized
   under [Emergency stop](#emergency-stop)), so that no running or waiting deploy replaces
   the version you restore.
2. Run `npx --no-install wrangler deployments status --name two-web-next-production --json`
   and record what serves now. Nothing stops you from replacing a version that someone else
   just deployed.
3. Confirm that the target is still restorable with the deployable versions check above.
   Nothing checks that the target still has every required secret. The old workflow refused
   a target that lacked one.

Then run `scripts/rollback.sh production web <version-id>` with the
recorded known-good Worker Version ID. A failed promotion in `scripts/deploy.sh` tries to roll
back, but that can fail, so [check the live version](#check-the-live-version) then too.

Afterwards, [verify the recovery](#verify-the-recovery), including
[Check the live version](#check-the-live-version) (the target must serve alone at 100%, and
ordinary-traffic smoke with `--expected-version-id <version-id>`):

```bash
node bin/smoke.mjs https://togetherweown.com --allow-indexable \
  --expected-version-id <version-id>
```

`/up` `revision.version_id` must equal that ID. The smoke uses ordinary traffic and sends no
`Cloudflare-Workers-Version-Overrides` version-override header, so it proves normal routing.
Worker versions that predate the `/up` revision marker cannot pass it. Versions that predate
the session-free public API also fail on `/api/public/events` and `/openapi.json`.
A failed smoke does not undo the rollback: the restored version stays live.

A rollback does **not** undo Postgres migrations, data writes, Discord side effects, queue
messages or external-resource changes. The next deploy ships `main` again, so merge the fix
or the revert before you start one. Record the rollback deployment and the previous and current version IDs.

#### What a production deploy checks

[Deploy and record the rollback pointer](#deploy-and-record-the-rollback-pointer) lists the
steps of a deploy. Before the merge, the PR gates are the required `Check` job, the review
(`pr-verdict`), CodeQL (no errors or high-severity security alerts) and resolved review
threads. During the deploy, the script stops if a build, secret name, moderator, migration,
smoke or error-rate check fails. An error-rate check with fewer than 20 requests lets the
promotion continue. After the web Worker reaches 100%, the script deploys the alert Tail
Worker and the Jobs Worker, and the workflow requests `/up`. If the Tail or Jobs Worker
deploy or that `/up` request fails, the run is red, the new web version stays at 100% and
nothing rolls back.

Do not rely on any of these. They ran in the old workflows and nothing runs them now:

- **Staging evidence.** No staging deploy, E2E run, soak, rollback drill or comparison with
  production has to pass first.
- **Live commit.** Nothing compares the commit with the live one. Deploying the commit that
  is already live uploads and promotes a new version of it. Rerunning an old run deploys
  that run's commit, even if a newer one is live, until a newer migration has been applied
  (after that, the old run stops at `db-migrate.mjs plan` because the ledger is ahead of
  its journal).
- **Rollback target.** The script records the version it replaces, but only after it has
  applied migrations. It stops there unless one version serves 100%.
- **Version identity.** The last smoke uses ordinary traffic but does not check which version
  answered. To check, use the smoke command under [Production](#production) with the new
  version ID.
- **Watch and rollback after the run.** No job watches the new version for 30 minutes or
  rolls it back later. Watch it yourself when the change needs that.
- **Release tag and notification.** A deploy only posts the `deploy / production` commit
  status. `release.yml` tags separately and deploys nothing.

The scripts behind those checks are still in `ci/`, for example `resolve-promotion-sha.mjs`,
`rollback-target.mjs`, `staging-soak-receipt.mjs`, `post-deploy-watch.mjs`,
`deploy-notify.mjs` and most modes of `production-deploy-gate.mjs`. The
[old runbook](https://github.com/TogetherWeOwn/two-web-next/blob/f5b3e6b5ba08f198aa407f188fb3e36225c27b36/docs/runbook.md) describes how they ran.

#### Emergency stop

> **After a secret leak**, [recover the rotation](#recover-a-failed-rotation-after-a-leak)
> before using these steps. Do not cancel an active promotion or restore a version with the leaked value.

[Clear the production queue](#clear-the-production-queue-before-recovery): cancel the
waiting deploys and attaches first, then deal with the active run. Then
[roll back](#production) if the live version is bad, and
[verify the recovery](#verify-the-recovery).

Historical: until [#3520](https://github.com/TogetherWeOwn/two-web-next/pull/3520),
promotions and the `rollback-production` workflow shared the
`production-worker-mutation` lock. Neither that lock nor that workflow exists now.

#### Production trigger reconciliation (manual, domain-safe)

Promoting a Worker Version does not apply cron schedules or queue consumers,
and neither `wrangler deploy --env production` nor `wrangler triggers deploy
--env production` may be used to apply them on the web Worker: both re-sync
routes and custom domains, retry provisioning the already-attached apex, and
fail with Cloudflare 100117. Both production schedules and both production
consumers live on `two-web-jobs-production` (`wrangler.jobs.jsonc`
`env.production`); the web `env.production` only produces.
`test/probe-workflows.test.ts` and `test/jobs-worker-config.test.ts` pin the
literal reviewed schedules and consumers, so any change fails CI until the
tests are updated in the same release PR. If drift remains after the deploy, the
authorized production principal reconciles only that trigger kind and reads back
the result. `node ci/check-production-triggers.mjs` automates the
read-and-compare (exit 0 clean, 1 drift, 2 unreadable); the manual steps
remain the mutation path. These endpoints manage schedules and consumers
only and never touch custom domains or DNS. Never delete/recreate the apex
DNS record or the custom domain, and never remove consumers to hide an
incident (see [Queue containment](#queue-containment-drain-and-failed-job-replay)).

A production deploy switches Jobs through the gate and runs `wrangler triggers deploy` for the Jobs Worker, which applies its
reviewed crons and adds or updates its reviewed consumers. It does not remove a consumer
that the config no longer names. Use the steps below when the live state still differs.

1. Read the live state (metadata reads, no mutation; approved Cloudflare
   credentials must already be injected, never supplied on argv). Resolve
   queue names to IDs first; the consumer endpoints take the queue ID.
   The token is read from the environment inside node, never placed on
   argv, so it never appears in `ps` or `/proc/<pid>/cmdline`:

   ```bash
   (
     set -euo pipefail
     : "${CF_ACCOUNT_ID:?production account id}"
     : "${CLOUDFLARE_API_TOKEN:?injected, never on argv}"
     CF_TOKEN="$CLOUDFLARE_API_TOKEN" CF_ACCT="$CF_ACCOUNT_ID" node -e '
       const token = process.env.CF_TOKEN;
       const acct = process.env.CF_ACCT;
       (async () => {
         for (const p of [
           `/accounts/${acct}/workers/scripts/two-web-next-production/schedules`,
           `/accounts/${acct}/workers/scripts/two-web-jobs-production/schedules`,
           `/accounts/${acct}/queues`,
         ]) {
           const r = await fetch("https://api.cloudflare.com/client/v4" + p, {
             headers: { authorization: "Bearer " + token },
           });
           const d = await r.json();
           if (!d.success) { console.error(JSON.stringify(d.errors)); process.exit(1); }
           console.log(JSON.stringify(d.result));
         }
       })();
     '
   )
   ```

   Compare the jobs schedules against `wrangler.jobs.jsonc`
   `env.production.triggers.crons` (the web script must hold none), and each
   production queue's consumers (`GET .../queues/<queue_id>/consumers`)
   against the jobs `env.production.queues.consumers`. Identical means
   nothing to do.
2. On cron drift only, replace the owning script's schedules with the
   reviewed crons: `PUT
   .../workers/scripts/two-web-jobs-production/schedules` with `[{"cron":
   "<each reviewed cron>"}]`, then repeat the GET read-back until it
   matches. Residue on the web script clears the same way with `[]`.
3. On consumer drift only, reconcile that queue's consumer with the
   reviewed `script_name`, `type: "worker"` and settings, then repeat the
   list read-back until it matches. Wrangler maps the jobs config keys to
   API fields: `max_batch_size` → `batch_size`, `max_batch_timeout`
   (seconds) → `max_wait_time_ms` (milliseconds, so `5` becomes `5000`;
   copying `5` verbatim would set a 5 ms wait), `max_retries` unchanged.
   `PUT` replaces the whole consumer, so send every setting every time;
   if the reviewed config gains `dead_letter_queue`, `max_concurrency` or
   `retry_delay`, include those too. Consumers attach a queue to a script
   and survive version promotions; only an actual config change needs this
   step.
   - Consumer missing (the read-back lists no worker consumer for this
     script on the queue): create it with `POST
     .../queues/<queue_id>/consumers` and this body (current reviewed
     values): `{"type": "worker", "script_name":
     "two-web-jobs-production", "settings": {"batch_size": 10,
     "max_retries": 10, "max_wait_time_ms": 5000}}`.
   - Consumer exists: replace it with `PUT
     .../queues/<queue_id>/consumers/<consumer_id>` and the same body.
   Record the before/after read-backs with the release evidence.

#### Staging (manual)

```bash
(
  set -euo pipefail
  # REMOTE MUTATION: run only after the incident's rollback decision.
  read -r -p 'Recorded known-good Worker version ID: ' GOOD_VERSION
  : "${GOOD_VERSION:?A recorded Worker version ID is required}"
  rollback_rc=0
  status_rc=0
  ./scripts/rollback.sh staging web "$GOOD_VERSION" || rollback_rc=$?
  npx --no-install wrangler deployments status --name two-web-next --json || status_rc=$?
  if (( rollback_rc != 0 )); then exit "$rollback_rc"; fi
  exit "$status_rc"
)
```

A refusal before the switch leaves traffic unchanged. If Cloudflare did not confirm
the switch, it may already be live or land later. Check deployments even after a
nonzero exit. Run `node ci/alert-writers.mjs resolve staging` and follow
[unanswered switches](jobs-handoff.md#rolling-back-with-stored-alerts) before
assuming the previous version is safe. Prove the target is live on all routes: `curl -fsS
https://next.togetherweown.com/up` must show `revision.version_id` equal to
`$GOOD_VERSION` (a Version uploaded before the marker existed reports no
`revision`; use the `deployments status` output for it). It does **not** undo Postgres migrations, data writes,
Discord side effects, queue messages or external-resource changes. Check schema
compatibility first; keep the release workflow from redeploying the bad head.
Record the rollback deployment and previous/current version IDs. Do not claim a
rollback was rehearsed unless there is an execution receipt; the staging
receipt is in the rehearsal record below.

Official references: [Wrangler rollback](https://developers.cloudflare.com/workers/wrangler/commands/workers/#rollback)
and [rollback limits](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/#limits)
(last 100 published versions; resource/class-lifecycle changes can prevent it).

### Staging rehearsal: Worker rollback and DNS flip-back

Staging only, and a kept historical record: host `next.togetherweown.com`,
Worker `two-web-next`. Never run these steps against `togetherweown.com`,
`www` or `two-web-next-production`; the production flip completed with the
cutover close on 2026-10-12 ([archived freeze note](cutover-freeze.md)).
Every command marked REMOTE MUTATION changes staging traffic for about
10 seconds.

Credentials stay in the environment, never on argv. The rollback half needs
Workers Scripts edit (`CLOUDFLARE_API_TOKEN`). The DNS half also needs Zone
DNS edit on `togetherweown.com` plus Workers custom-domain edit (`CF_TOKEN`
below). The deploy token has **no** DNS edit: on 2026-10-02 a record create
returned `10000 Authentication error`. The DNS token needs both scopes: a token
with Zone DNS edit only passes the record calls and returns the same `10000`
on every `/accounts/*/workers/domains` call (seen 2026-10-03), so steps 10 and
12 cannot run. On any such error, stop and use the `Operator:` card; do not
try another token.

Shared helpers for one shell session (`RUN_DIR` is a private scratch
directory; `cfapi` reads its token from `CF_TOKEN` and fails on API errors):

```bash
export RUN_DIR="$(mktemp -d)" CF_ACC="<account id>" CF_ZONE="<togetherweown.com zone id>"
# CF_ACC: the 32-hex id in the table printed by `npx --no-install wrangler whoami`.
# CF_ZONE: only the DNS half below needs it.
cfapi() { # usage: cfapi METHOD PATH [JSON]
  node -e 'const [m,p,b]=process.argv.slice(1);
    fetch("https://api.cloudflare.com/client/v4"+p,{method:m,body:b,headers:{
      authorization:"Bearer "+process.env.CF_TOKEN,"content-type":"application/json"}})
    .then(r=>r.json()).then(d=>{if(!d.success){console.error(JSON.stringify(d.errors));process.exit(1)}
      console.log(JSON.stringify(d.result))})' "$@"
}
probe() { # about one line per 1.3 s: epoch-ms, /up status, X-TWO-Origin (blank if absent), DISC_PATH status
  # DISC_PATH: a public path whose status differs between N and N+1 (step 2); /up if none does.
  local i=0
  while :; do
    i=$((i + 1))
    printf '%s %s %s\n' "$(date +%s%3N)" "$(curl -s -o /dev/null -D - --max-time 5 \
      "https://next.togetherweown.com/up?rehearsal=$i" | tr -d '\r' |
      awk 'NR==1{s=$2} tolower($1)=="x-two-origin:"{o=$2} END{print s, o}')" \
      "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 \
      "https://next.togetherweown.com${DISC_PATH:-/up}?rehearsal=$i")"
    sleep 1
  done
}
served_versions() { # usage: served_versions FROM_MS TO_MS -> version switches, oldest first
  CF_TOKEN="$CLOUDFLARE_API_TOKEN" cfapi POST "/accounts/$CF_ACC/workers/observability/telemetry/query" \
    "{\"queryId\":\"rehearsal\",\"view\":\"events\",\"limit\":100,\"timeframe\":{\"from\":$1,\"to\":$2},
      \"parameters\":{\"filters\":[{\"key\":\"\$metadata.service\",\"operation\":\"eq\",
      \"type\":\"string\",\"value\":\"two-web-next\"}]}}" |
  node -e 'const e=JSON.parse(require("fs").readFileSync(0)).events.events
      .map(x=>[x.timestamp,x.$workers?.scriptVersion?.id]).sort((a,b)=>a[0]-b[0]);
    let p;for(const[t,v]of e)if(v!==p){console.log(new Date(t).toISOString(),v);p=v}
    console.log("events",e.length)'
}
```

The telemetry query returns only the newest 100 events. Keep each window to
40 seconds or less while one probe runs, and check the event count.

**Worker rollback (N+1 to N and back)**

1. Obtain a confirmed exclusive staging deploy/migration hold before any
   rehearsal mutation. The DevOps & Reliability Engineer coordinates the
   staging release owner and authorized migration/import operators: they must
   hold automatic and manual staging deploy admission and schema/import writes,
   and confirm that queued or active staging deploy/migration work has reached
   a safe disposition. Do not casually cancel an in-flight migration/DDL.
   Record each owner's acknowledgement, effective hold mechanism, target,
   start/end window and release procedure in the drill receipt. A merge freeze
   alone does not exclude already queued work. If the hold cannot be confirmed,
   stop; a quiet Actions page or historical workflow runtime is not exclusion.
   The observed nine-minute deploy lead time is not a lock or a minimum runtime.
   Keep the hold through DNS steps 8–14 and final state verification, not just
   the Worker half: a staging deploy can reclaim the same custom domain during
   the DNS flip. With the authorized DNS operator, re-confirm it immediately
   before each rollback/roll-forward mutation and each DNS mutation. If it lapses
   or another deploy, migration or schema change appears, stop further drill
   mutations and follow
   the [collision response](cutover-rollback.md#staging-collision-response), not an automatic
   restoration to the captured version. Record the live version, bindings and
   applied schema/journal identity from authorized release/migration evidence
   before selecting N; source-file compatibility alone does not prove live
   schema compatibility.
2. Save `npx --no-install wrangler deployments list --name two-web-next --json`
   as `$RUN_DIR/dep-before.json`. It returns only the 10 newest deployments, so
   N must be among them. N+1 is the active version. The previous deployment is
   the default N, but adjacent versions are often code-identical: any merge
   redeploys, including workflow-only and e2e-only changes. Then only
   telemetry can tell N from N+1. Prefer the newest N whose source differs on
   a public route (`git diff --stat "$N_SHA" "$N1_SHA" -- src public`) and
   that has no migration or binding drift
   (`git diff --exit-code "$N_SHA" "$N1_SHA" -- drizzle migrations.lock ci/db-migrate.mjs wrangler.jsonc`).
   Set `DISC_PATH` to a public path whose status differs between N and N+1.
   When both versions were deployed with the `/up` revision marker, read
   `revision.version_id` from `/up` instead: it names the serving version
   directly and needs no discriminator.
   Map each version to its commit using the same deploy job's checkout
   `ref`/`HEAD`, the successful `Staging gate passed: <sha>` immediately before
   deployment, and the `Current Version ID:` from `Deploy to Cloudflare
   Workers`. A deployment's `created_on` near that step's `completed_at`
   (Actions jobs API) helps locate the job, but is not source proof alone.
   For a `workflow_run` deploy, the run's `head_sha` can be main's newer tip;
   printed `GITHUB_SHA` values can also vary by step and are not checkout
   receipts. If checkout, gate SHA and version cannot be correlated, do not
   guess the source. Deploys are not tagged yet.
3. Baseline: `node bin/smoke.mjs https://next.togetherweown.com | tee "$RUN_DIR/smoke-base.log"`.
   Record any existing failures. The rehearsal compares against this
   baseline; it does not require it to be green. Before rolling back, prepare N's
   own smoke and its locked dev dependencies (`parse5` is needed for Kit Home).
   Stop before step 5 if preparation fails.

   ```bash
   (
     set -euo pipefail
     : "${N_SHA:?}"
     mkdir "$RUN_DIR/n"
     paths=(bin ci package.json package-lock.json)
     if git cat-file -e "$N_SHA:.npmrc" 2>/dev/null; then paths+=(.npmrc); fi
     git archive "$N_SHA" "${paths[@]}" | tar -x -C "$RUN_DIR/n"
     npm ci --prefix "$RUN_DIR/n" --include=dev --ignore-scripts --no-audit --no-fund
   )
   ```

4. In a second terminal, start the probe loop:
   `probe | tee "$RUN_DIR/probe-rollback.log"`.
5. Roll back, with timestamps:

   ```bash
   (
     set -euo pipefail
     : "${N_VERSION:?}"
     # REMOTE MUTATION: staging Worker only.
     echo "T0 $(date +%s%3N)" | tee -a "$RUN_DIR/times"
     rollback_rc=0
     timing_rc=0
     status_rc=0
     ./scripts/rollback.sh staging web "$N_VERSION" || rollback_rc=$?
     echo "T1 $(date +%s%3N)" | tee -a "$RUN_DIR/times" || timing_rc=$?
     npx --no-install wrangler deployments status --name two-web-next --json || status_rc=$?
     if (( rollback_rc != 0 )); then exit "$rollback_rc"; fi
     if (( status_rc != 0 )); then exit "$status_rc"; fi
     exit "$timing_rc"
   )
   ```

6. Prove that N serves. After 50 to 60 seconds, run
   `served_versions $((T0 - 4000)) $((T0 + 36000))`, then a second window
   that starts 36 seconds after T0. Record three intervals from T0: the first
   request served by N, the point after which no N+1 request appears
   (settled), and the number of non-200 probes. The probe's `DISC_PATH`
   column shows the same switch from plain HTTP. A window that returns exactly
   100 events hit the cap and can lose its oldest requests; check that the
   switch is still inside it. Then run N's own smoke; the
   HEAD smoke can expect an `/up` shape that N does not have yet:

   ```bash
   (
     set -euo pipefail
     node "$RUN_DIR/n/bin/smoke.mjs" https://next.togetherweown.com | tee "$RUN_DIR/smoke-n.log"
   )
   ```

   Run `served_versions` over the smoke window. Every event must show N.
7. Re-confirm the hold and unchanged live schema/bindings before rolling
   forward with `scripts/rollback.sh staging web "$N1_VERSION"` (the same block as step 5).
   If any intervening release/schema change is detected, stop and follow the
   collision response instead. Otherwise prove N+1 the same way and repeat
   the step 3 smoke; the result must match the baseline. After each mutation,
   save `wrangler deployments list --name two-web-next --json` and record the
   resulting deployment ID (not version ID), target allocation and message.
   Save the final list as `$RUN_DIR/dep-after.json`. The `-m` text is stored in
   the deployment's `annotations["workers/message"]`; the version itself shows
   `Message: -`.

   Compare `dep-before.json` and `dep-after.json` by deployment ID: the new
   IDs must be exactly the two recorded rehearsal deployment IDs, with the
   expected N and N+1 allocations and no other new deployment in the drill
   window. Overlapping entries must retain their recorded timestamps and
   version allocations. Allow oldest entries to roll off the ten-entry
   history window; their eviction is not a collision. For example, ten entries
   before plus two new deployments leaves eight overlapping entries and two
   oldest evictions afterward, not a four-deployment collision. Do not use a
   whole-list or symmetric-difference comparison. Unexpected new IDs or changed
   overlapping entries invalidate the drill and invoke the collision response.
   Missing expected IDs or insufficient overlapping history makes the check
   inconclusive, not pass: stop and ask the release owner for retained history.
   Confirm N+1 at 100% and unchanged schema/bindings, but do not release the hold:
   it must cover the DNS half and final verification in steps 8–14.

**DNS flip to the legacy target and back**

8. Re-confirm the same hold before the DNS snapshot, including the authorized
   DNS operator's acknowledgement that the remaining window covers flip,
   restoration and final checks. No confirmed hold means no DNS drill. For a
   DNS-only drill after a separately completed Worker half, acquire a fresh hold
   with the step 1 owners/mechanisms before this snapshot. Capture the current
   serving version as N+1 and its allocation/live schema/bindings as that drill's
   restoration baseline; do not reuse an earlier drill's pointer or baseline.
   Record the starting state and the legacy target:

   ```bash
   (
     set -euo pipefail
     cfapi GET "/accounts/$CF_ACC/workers/domains?hostname=next.togetherweown.com" | tee "$RUN_DIR/cd-before.json"
     cfapi GET "/zones/$CF_ZONE/dns_records?name=next.togetherweown.com" | tee "$RUN_DIR/dns-before.json"
     cfapi GET "/zones/$CF_ZONE/dns_records?name=staging.togetherweown.com" | tee "$RUN_DIR/legacy.json"
   )
   ```

   Expect one custom domain (`service` `two-web-next`) and one read-only
   proxied `AAAA 100::` record owned by the Worker. Set `CD_ID`,
   `LEGACY_A` and `LEGACY_AAAA` from these files. The legacy records are
   proxied with `ttl` 1 (auto).
9. Run `probe | tee "$RUN_DIR/probe-dns.log"` in the second terminal. The
   signal is the `two-web-next` marker on `/up`, which only Next sends.
10. Re-confirm the hold and unchanged Worker allocation/schema/bindings before
    the DNS mutation; if exclusion or compatibility has changed, stop and use
    the collision response. Flip to legacy. Between the calls the host has no
    record, so keep them in one block:

    ```bash
    (
      set -euo pipefail
      : "${CD_ID:?}" "${LEGACY_A:?}" "${LEGACY_AAAA:?}"
      rec() { printf '{"type":"%s","name":"next.togetherweown.com","content":"%s","proxied":true,"ttl":1,"comment":"staging flip-back rehearsal"}' "$1" "$2"; }
      # REMOTE MUTATION: staging host only.
      echo "D0 $(date +%s%3N)" | tee -a "$RUN_DIR/times"
      cfapi DELETE "/accounts/$CF_ACC/workers/domains/$CD_ID"
      cfapi POST "/zones/$CF_ZONE/dns_records" "$(rec A "$LEGACY_A")"
      cfapi POST "/zones/$CF_ZONE/dns_records" "$(rec AAAA "$LEGACY_AAAA")"
      echo "D1 $(date +%s%3N)" | tee -a "$RUN_DIR/times"
    )
    ```

11. Record the time from D0 to the first probe without the marker, and to the
    start of 10 consecutive probes without it. Also record the status that
    the legacy edge returns. Legacy Traefik has no router for `next.*`, so a
    404 or 5xx is expected and is not an app failure. On the 2026-10-03 run
    the Cloudflare edge answered **522** on `/up` and `/` (the connection to
    the legacy origin timed out; the cause was not established), with
    intermittent 503s in the window. Loss of the `two-web-next` marker, not
    the legacy status, is the flip signal. For production DNS recovery to
    legacy, the standing readiness precondition remains in
    [Before the production flip](#before-the-production-flip) below.
12. Re-confirm the hold and unchanged Worker allocation/schema/bindings before
    restoration, including before the fallback below. If exclusion or live
    compatibility has changed, stop and use the collision response rather than
    blindly reclaiming the domain. Otherwise flip back: delete the rehearsal
    records, then re-attach the custom domain:

    ```bash
    (
      set -euo pipefail
      # REMOTE MUTATION: staging host only.
      echo "B0 $(date +%s%3N)" | tee -a "$RUN_DIR/times"
      cfapi GET "/zones/$CF_ZONE/dns_records?name=next.togetherweown.com" |
        node -e 'for (const r of JSON.parse(require("fs").readFileSync(0)))
          if (r.comment === "staging flip-back rehearsal") console.log(r.id)' |
        while read -r id; do cfapi DELETE "/zones/$CF_ZONE/dns_records/$id"; done
      cfapi PUT "/accounts/$CF_ACC/workers/domains" \
        "{\"hostname\":\"next.togetherweown.com\",\"service\":\"two-web-next\",\"environment\":\"production\",\"zone_id\":\"$CF_ZONE\"}"
      echo "B1 $(date +%s%3N)" | tee -a "$RUN_DIR/times"
    )
    ```

    If the `PUT` fails, `npx --no-install wrangler triggers deploy --env=""` re-applies
    the custom domain from `wrangler.jsonc` without uploading code. If that
    also fails, staging has no record: escalate on the incident card at once.
13. Record the time from B0 to the first probe with the marker, and to the
    start of 10 consecutive probes with it. Repeat the step 3 smoke; it must
    match the baseline.
14. Read back as in step 8. Expect exactly one custom domain attached to
    `two-web-next` and only the Worker's read-only record, matching the saved
    DNS/custom-domain baseline except that the custom-domain ID can change.
    Confirm N+1 at 100%, prove the serving version with the `/up` revision marker
    or telemetry as in steps 2/6, and verify unchanged live schema/bindings against
    the baseline using authorized release/migration evidence. Unexpected drift
    or inconclusive evidence invokes the collision response; do not declare pass
    or release exclusion based only on the returned Next marker or smoke.
15. Only after step 14 confirms DNS/custom-domain restoration, the serving
    version, allocation and unchanged live schema/bindings may the authorized
    owners release the hold. Record their release acknowledgements and time in
    the receipt. If verification cannot complete within the held window, stop
    drill mutations and coordinate a safe disposition/hold extension with those
    owners; expiry is not a successful release or automatic recovery authority.
16. Historical: the rehearsal timings, version IDs, smoke results and
    discrepancies are kept in the rehearsal record below; do not run new
    drill mutations from this section as a live procedure.

Rehearsal record:

| Date (UTC) | Step | Command | First request on target | Settled | Non-200 probes |
|---|---|---|---|---|---|
| 2026-10-02 00:53 | rollback `62871bf4` (8cb9cff) to `60663623` (0515ef4) | 5.2 s | +8.9 s | +12.3 s | 0 of 150 |
| 2026-10-02 00:55 | roll forward `60663623` to `62871bf4` | 5.5 s | +6.6 s | +10.7 s | 0 of 90 |
| 2026-10-03 16:35 | rollback `81da0f67` (c07ad6b) to `cd470835` (4b12bef, five deployments back) | 4.4 s | +5.1 s | +5.1 s | 0 of 48 |
| 2026-10-03 16:36 | roll forward `cd470835` to `81da0f67` | 4.0 s | +6.0 s | +8.6 s | 0 of 42 |
| 2026-10-03 18:25 | DNS flip `next.*` to legacy (custom domain deleted, `A`/`AAAA` to legacy added) | 1.6 s | +1.2 s (first probe without the marker) | +11.2 s (10 consecutive without it) | legacy edge answered 522 and intermittent 503, not 200 |
| 2026-10-03 18:25 | DNS flip back (records deleted, custom domain re-attached) | 2.1 s | +3.2 s (first probe with the marker) | +14.7 s (10 consecutive with it) | n/a (smoke result in the notes below) |
| 2026-10-03 20:36 | rollback `59a88ba7` (331122e5) to `da612f07` (bfbaf4d5) | 3.7 s | +4.5 s (last 301 at +1.6 s, first 404 at +4.5 s) | +4.5 s, no alternation | 0 of 137 (both directions) |
| 2026-10-03 20:37 | roll forward `da612f07` to `59a88ba7` | 3.8 s | +9.6 s (last 404 at +8.2 s, first 301 at +9.6 s) | +9.6 s, no alternation | see above |
| 2026-10-04 08:51 | rollback `2e803af9` (487ef4a4) to `44878468` (4c65217e) | 4.7 s | +5.6 s | +5.6 s | 0 of 100 |
| 2026-10-04 08:52 | roll forward `44878468` to `2e803af9` | 3.8 s | +5.5 s | +5.5 s | see above |

Notes from the 2026-10-04 run (probe cadence about 1.3 s; both directions in
one probe loop, 100 probes, none non-200; the whole Worker half took 136 s):

- N+1's source is `487ef4a4`: [deploy run 455, job 111399209102](https://github.com/TogetherWeOwn/two-web-next/actions/runs/37189725072/job/111399209102)
  checks out that `ref`/`HEAD`, logs `Staging gate passed: 487ef4a4…` at
  08:50:28 UTC immediately before deployment, and logs version `2e803af9`
  at 08:50:34 UTC. The run's API `head_sha` (`72c4f435`) and migration-step
  `GITHUB_SHA` environment lines are not source receipts.
- N was the newest deployment whose Worker code differs from N+1: it predates
  the dependency bump (#409) and the numeric `tabindex` change (#469). The
  other 5 of the 7 commits between them change workflow, test or backup files
  only. `/up` returns 200 on both and no public path has a status that
  differs, so only telemetry (`$workers.scriptVersion.id`) shows which version
  served. It shows one switch in each direction and no alternation: first N
  request at +5.6 s, first N+1 request after the roll forward at +5.5 s.
- `ci` was running on `main` for the next commit while the drill ran; no
  `deploy` run was active. The deployment list gained `a58f67e3` and
  `77c4c9b9` only and ended on `2e803af9` at 100%, so the narrower idle rule
  in step 1 held.
- Telemetry lags the request. A window queried 4 s after N's own smoke returned
  0 events; the same window queried about 3 minutes later returned 49 events, all
  N. Query the smoke window at least 60 s after the smoke, or re-query it.
- The smoke now covers 17 routes (`/__smoke_unknown_route__` was added). It
  passed 17 of 17 on N+1 before, on N with N's own `bin` and `ci`, and on
  N+1 after the roll forward.
- `wrangler queues info` (read-only) on `two-sync-event` and
  `two-internal-action` showed one producer and one consumer each, both
  `worker:two-web-next`. Staging `/up` reported `queue.failed` 161 and an
  oldest pending message of 9.7 hours; it stays `healthy` under the thresholds.
- The DNS half was not re-run; it was rehearsed on 2026-10-03 at 18:25 (rows above).

Notes from the 2026-10-03 20:36 run: the discriminator was the plain-HTTP
status of `/events/01arz3ndektsv4rrffq69g5fab.ics` (301 on `59a88ba7`, 404 on
`da612f07`); the only source difference between the two was the lowercase-ULID
redirect fix, with no migration, binding or `wrangler.jsonc` drift. Smoke
passed 16 of 16 on `59a88ba7`, on `da612f07` (its own smoke) and on `59a88ba7`
again. Telemetry windows hit the 100-event cap, and on the roll forward they
showed the versions alternating for about 4 s while the discriminator probe saw
one switch. The first rollback attempt used a mistyped version ID and failed
closed (`100146`, no deployment created); the retry used the full ID from
`deployments list`. The Worker ended on `59a88ba7` at 100%.

Notes from the 2026-10-03 18:25 DNS run (token with Zone DNS edit and account
custom-domain edit; only `next.togetherweown.com` was touched):

- The marker disappeared 1.2 s after the flip and 10 consecutive probes
  without it took 11.2 s; the way back took 3.2 s and 14.7 s. The flip back
  restored the same custom-domain ID (step 14 still says it can change).
- The custom-domain `DELETE` returns an empty body, so a helper that parses
  JSON logs a parse error. The delete still took effect: the marker was lost
  and the legacy records served.
- The legacy `staging.*` origin did not answer `next.*` with a Traefik 404.
  It answered 522 (and intermittent 503) at the Cloudflare edge. The
  rollback timing stands because marker loss was detectable regardless.
- The zone was clean afterwards: one custom domain and the Worker's read-only
  `AAAA 100::` record. Smoke was 16 of 16 before and after.

Notes from the 2026-10-03 16:35 run (probe cadence about 1.3 s; both directions in one
probe loop, 95 probes in all, none non-200):

- N was five deployments back because the adjacent one (`4bac3ea9`, 39b2965)
  differed from N+1 only in e2e and workflow files, which is the same Worker
  code. `cd470835` predates the lowercase-ULID `/e/:key` redirect, so the
  probe path `/e/01abcdefghjkmnpqrstvwxyz12` returned 404 on N and 301 on
  N+1. That showed the serving version from plain HTTP, not only from
  telemetry. No migration, binding or `wrangler.jsonc` difference separated N
  and N+1.
- Rollback switched once, with no alternation between versions. The
  probe saw its last 301 at +3.6 s and its first 404 at +4.9 s. The roll
  forward alternated for 2.6 s (+6.0 s to +8.6 s) before only N+1 served;
  the probe saw its last 404 at +4.3 s and its first 301 at +5.7 s. Both 40
  second telemetry windows returned exactly 100 events, the cap, with the
  switch still inside them.
- The baseline smoke on N+1 passed 16 of 16 routes (the 2026-10-02 `/events*`
  500s are gone), N's own smoke passed 16 of 16 on N, and the HEAD smoke passed 16 of
  16 after the roll forward. Every telemetry event in the N smoke window
  showed N.
- Both rollbacks ran non-interactively with `-y` ("Using fallback value in
  non-interactive context: yes") and created deployments `d252c38a` and
  `2698ae3d`. `dep-before.json` and the final list differ only by those two,
  so no merge deploy landed in the window. The Worker ended on `81da0f67`
  at 100%, the pre-rehearsal version. The whole Worker half took 134 s
  (baseline smoke to final smoke) with 50 s settle waits.
- `deployments list` and `versions list` both return only 10 entries.
- The DNS half was not run in this window. It was rehearsed later the same
  day, at 18:25 UTC (rows above).

Notes from the 2026-10-02 run:

- Both versions send the same `/up` marker, so only telemetry
  (`$workers.scriptVersion.id`) proves which version served a request.
  Requests from one client alternated between versions for about 4 seconds
  before they settled.
- The HEAD smoke failed the same 9 assertions on both versions: `/events`,
  `/events.rss` and `/events.ics` returned 500, and `/up` lacked the fields
  that HEAD expects. N's own smoke passed `/up` and failed only the 8
  events assertions. The failures were present before the rehearsal.
- For proxied records, resolvers only ever receive Cloudflare anycast
  addresses (`ttl` 1, auto). The DNS flip therefore depends on how fast
  Cloudflare applies edge configuration, not on resolver TTL expiry.

## Final import and reconcile

Historical cutover record: this was cutover plan step 2, the final legacy
import with the reconcile report. It required paused legacy writes and a
quiescent import destination. The [archived freeze note](cutover-freeze.md)
is a withdrawn proposal, not evidence that its proposed freeze was applied;
the actual cutover receipts remain on the cutover card in the team tracker.
Do not run this as a live procedure; the importer commands below are kept
as the cutover record. Both
snapshots in this section were production mutations through the authorized
operator procedure; the steps below name only environment variable **names**,
never values. Credentials stay in the environment, never on argv.

Ordered commands (one shared fixed cutoff for every importer and the
verifier; the importers derive it from the same retention window):

```bash
# 1. Snapshot order: users/profiles, events/RSVPs, content/funnel, audit.
node bin/import/users-profiles.mjs --apply
node bin/import/events-rsvps.mjs --apply
node bin/import/content-funnel.mjs --apply
node bin/import/audit.mjs --apply   # add --enable-grants only after admission review
# 2. Reconcile what the importers wrote.
node bin/import/verify.mjs --cutoff <ISO-UTC> --json verification.json --markdown verification.md
```

Connections come only from `LEGACY_DATABASE_URL` and `DATABASE_URL`. The
content/funnel and audit importers also read `LEGACY_DATABASE_SCHEMA` and
`DATABASE_SCHEMA` when the legacy snapshot and the Next schema differ.
`--dry-run` previews with no writes; `--apply` is the only write mode.

Exit codes:

| Exit | Meaning | Operator action |
| --- | --- | --- |
| 0 | Complete match for the configured projection | Proceeded to the next cutover step |
| 1 | Data diff or incomplete mapping | Stop. Triage by named key (`missingKeys`, `extraKeys`, `mismatchKeys`, `mappingGaps`); repair with a same-key importer re-run where the update rules permit, or with separately approved backup/repair recovery |
| 2 | Configuration, connection, query or output error | Stop. Fix the tool invocation or environment, then re-run |

Caveat: once traffic starts, rows created natively on Next appear outside
the imported set (`legacy_id IS NOT NULL` on the Next side), never as
extras. Stop rule: a re-run is not an undo — it repairs same-key values
only where the importer update rules permit
([cutover-rollback.md row 4](cutover-rollback.md#production-cutover-capability--reverse-map)).
Wrong identities or keys, extra rows and lost overwritten state need
separately approved backup/repair recovery under writer holds. The
counts-only `verification.json` / `verification.md` were archived with the
cutover evidence; the reports carry keys and counts, never row values.

### Before the production flip

Historical cutover context: the pre-flip gate required a saved legacy
record set for the apex and `www`, HTTP 200 on `/` and `/up` from legacy,
and the apex `/up` identity `X-TWO-Origin: two-web`
([before-phase contract](cutover-check.md#phase-contract-and-prerequisites)).
Staging's 522 did not prove production readiness. These were cutover
requirements, not evidence of the legacy origin's current readiness.

**Standing DNS recovery precondition:** before any separately authorized
production DNS recovery to legacy, confirm that the legacy origin can serve
the apex with HTTP 200 on `/` and `/up`, including `X-TWO-Origin: two-web`
on `/up`. Validate the saved apex/`www` records, proxy/TTL settings and current
host/attachment inventory under the incident operator's reviewed procedure
([production recovery map](cutover-rollback.md#staging-dns-restoration-and-import-recovery-limits)).
A 522 or other 5xx from legacy, or a missing origin marker, means the recovery
path is not proven: stop before DNS mutation. A response from the currently
serving Next Worker does not establish legacy readiness. This prerequisite
does not authorize production probes or DNS changes, and the staging drill
is not an executable production recovery procedure.

## 48h post-flip watch

The inaugural watch is closed: it ran 2026-10-10 00:52 UTC to 2026-10-12
00:52 UTC, and the cutover closed on 2026-10-12
([archived freeze note](cutover-freeze.md); exit details are on the cutover
card in the team tracker). This section remains the standing watch
procedure after a separately authorized (re-)flip; it does not authorize a
new flip or production probes outside that window. The archived freeze
note is a withdrawn proposal, not evidence that its proposed freeze was
applied. No freeze is implied by this watch: any future freeze needs a
separate declaration with new dates and explicit lift terms.
Everything in this section is read-only or GET-only except that OAuth
start/callback routes may write throttle records, OAuth starts may issue or
sweep one-use journey records, and OAuth callbacks may consume them; there are
no other production writes, migrations, credential changes or queue purges. Any
Sev-1 goes to containment below and the production rollback pointer, never to a
live fix or a credential swap.

**What to check:**

- Pager: `error.alert` / `queue.failing` delivery for the whole 48h, per
  [runbook-alerts.md](runbook-alerts.md) (redacted Tail receipts; source
  traces stay the diagnostic fallback).
- `GET /up` on the apex: HTTP 200 with `db:ok`, `pending_migrations:0` and
  the existing queue envelope, the same readiness bar as the production
  deploy smoke in
  [scripts/deploy.sh](../scripts/deploy.sh) `production`.
- `node ci/cutover-check.mjs --phase after --target togetherweown.com --json`
  (the [after gate](cutover-check.md#phase-contract-and-prerequisites)):
  unauthenticated, GET-only, no database client. OAuth start/callback
  routes can record throttles, and OAuth starts can issue or sweep one-use
  journey records, so run it only inside this watch, never as a casual probe.
- Lighthouse against the production origin once within 24h. Run
  `npm run lighthouse:origin -- https://togetherweown.com` (the
  `watch-lighthouse` workflow was [removed with the old setup layer](https://github.com/TogetherWeOwn/two-web-next/pull/3520)); it is GET-only and use the unchanged thresholds in
  [ci/lighthouserc.cjs](../ci/lighthouserc.cjs). During the Ember and SvelteKit
  migration, a performance miss can leave the run green. Use `watch-summary.md`
  for per-route sample completeness, not as proof of a pass. In the evidence
  artifact (`.lighthouseci/` for a direct run), open `manifest.json` and
  `assertion-results.json` in `mobile-attempts/attempt-N/`, where `N` is the
  final attempt reported in the run log.
  The budget criterion requires complete collection and valid final-attempt
  assertion results with zero misses. An empty result array is valid; a
  missing or unreadable result file, `assertions: "unknown"` in the manifest,
  or results from an earlier attempt cannot establish a pass.
  Record the evidence link and each measured route's verdict on the incident
  or release card. For a `warn`, record the metric, measured value and
  threshold: it is a budget miss. Check `origin-collect-diagnosis.md` when
  present; a Chrome harness crash (no assertion result) is rerun once,
  never read as a pass.
- Playwright GET-only guest journeys (homepage, static leaves, events
  list, one published event, robots/sitemap): no sign-in, no RSVP, no
  join, no writes of any kind.
  Run them with `npm run e2e:watch` (the `watch-guest-journeys` workflow was
  [removed with the old setup layer](https://github.com/TogetherWeOwn/two-web-next/pull/3520); origin pinned by `WATCH_ORIGIN`; a non-GET
  request is aborted and fails the run), never from a controller.

```bash
(
  set -euo pipefail
  curl -sS --max-time 10 https://togetherweown.com/up
  node ci/cutover-check.mjs --phase after --target togetherweown.com --json
)
```

**Cadence:** measure from the authorized (re-)flip time (`T0`): pager
continuously; `/up` every 15 minutes for the first 4h, then hourly; the full
after-gate at T0+1h, T0+24h and T0+48h; Lighthouse and the GET-only journeys
once within the first 24h.

**Exit criteria:** 48h elapse with no Sev-1 — no pager storm, `/up` 200
with `db:ok` and zero pending migrations throughout, after-gates green,
and guest journeys within budget. Verify Lighthouse is within budget from
complete per-route evidence, not the workflow status. A reported miss or
incomplete evidence does not meet this criterion. The DevOps & Reliability
Engineer records the exit on the incident or release card. If a freeze was
separately declared for this window, its authorized owner lifts it only
under that declaration's terms; watch exit alone does not lift a freeze.

**On a Sev-1** (pager storm, `/up` non-200 or `db:error`/pending nonzero,
a red after-gate, or member-visible breakage): contain per the queue and
outage sections above, then [roll back production](#production)
with the recorded prior version ID. A Worker rollback does not undo schema, data or Discord side
effects. The 48h clock restarts
after the re-flip.

## Read `/up` without mistaking liveness for readiness

`/health`, `/healthz` and `/db-ping` are **retired**, unregistered diagnostic
paths: GET returns ordinary **404**, not health or DB evidence. The generic 404
page may try optional event suggestions and tolerates their DB failure; it is
not a DB-free diagnostic. See [retired-route fixtures](../test/db-ping.test.ts).

`GET /robots.txt` is DB-free and can check local Worker startup; it does not
prove deployment readiness.
`GET /up` is **readiness**: a required-secret presence check, a read-only DB
ping and web migration-ledger read, plus the unchanged queue object. It has `Cache-Control: no-store`, no session/auth
lookup, and no cookies. No migration is run or repaired by this endpoint.

Wherever the `version_metadata` binding `CF_VERSION_METADATA` is declared
(the staging and production web Workers), a ready or failing body also carries
`revision: { version_id, commit }`. It is informational and never changes the
HTTP status. `version_id` is the Worker Version ID (the `wrangler rollback`
argument). `commit` is the deploy commit parsed from the version tag (the
bare staging SHA or the first component of the production
`<sha>-<run-id>-<run-attempt>` tag), shown only as a full lowercase 40-hex SHA
and `null` otherwise, so an arbitrary manual tag never reaches the public body.
`node bin/revision-check.mjs <origin> [<sha>] [--json] [--help]` reads it: with
a SHA it fails unless that commit is live, without one it only logs what is
live. `--json` emits a versioned verdict (`version`, `mode`, `commit`,
`verified`, `code`, `next_action`, plus `expected_commit` in verify mode) to
stdout with no attempt chatter; in verify mode `commit` is the live commit on
success and `null` on failure while `expected_commit` is the requested SHA.
`--help` prints usage to stdout and probes nothing.

DB/schema readiness uses the web stores' `databaseUrl()` selection: nonempty
`DATABASE_URL`, otherwise `DB.connectionString`. If that selected database fails,
readiness fails; it never substitutes the other target. The queue retains its
existing `DB.connectionString ?? DATABASE_URL` selection. When both reads select
the same URL, they share a two-slot client; otherwise each uses a one-slot client
and is independently measured and cleaned up within the same response deadline.

The journal (`drizzle/meta/_journal.json`) is embedded in the Worker at build
time. Only web tags `1000–1999` are checked for exact `created_at` membership;
bot rows and grandfathered `0000/0001` tags do not participate. A newer bot or
web row cannot hide an earlier missing web migration. An empty ledger counts
all bundled web migrations as pending; an unreadable or malformed ledger reports
`null`, never a false zero. Volatile `clock_timestamp()` avoids Hyperdrive query caching.

The Worker prefers the owner-controlled [timestamp view](web-readiness-projection.sql)
`web_readiness.migration_timestamps`. Only a confirmed absent view permits the
transitional read of `drizzle.__drizzle_migrations`. A permission error, timeout,
or malformed result never permits fallback. Before the view exists, the failed
view read and absence check add two transactions within the same response deadline.
The migration and deploy pipeline does not apply the view. In a separate rollout,
commit the schema, view, and runtime `USAGE` and `SELECT` grants in one transaction:
a schema that exists without the runtime grant can make `/up` return 503 even
while the legacy ledger is readable. Coordinate ledger revocation separately. A
Worker that only knows the legacy ledger cannot report migration readiness once
its direct access is removed. Do not treat this change as release or rollback
qualification.

DB ping + ledger share a **3-second response deadline**, running in parallel with
the existing 3-second queue deadline. Each ping, ledger and queue read runs in a
short read-only transaction with transaction-local **1-second statement** and
**750-ms lock** limits. After connection acquisition, these limits shrink to the
remaining response budget (with a 250-ms margin). After timeout setup succeeds,
the installed statement limit must still fit the remaining budget, otherwise
no read starts. This also covers a delayed setup reply, without an unbounded
retry/reset loop. Server limits abort active work even when disconnect alone
would leave a lock-waiting backend. Request-owned clients close without waiting to drain;
injected clients retain their own lifecycle. No session/global settings or
migrations are changed. Exception messages, SQL and credentials are never
returned/logged by this health path.

Sources: [PostgreSQL statement/lock timeouts](https://www.postgresql.org/docs/current/runtime-config-client.html#RUNTIME-CONFIG-CLIENT-STATEMENT),
[Hyperdrive transaction-scoped SET](https://developers.cloudflare.com/hyperdrive/concepts/connection-pooling/),
[Postgres.js transactions](https://github.com/porsager/postgres#transactions).

| DB/schema outcome | HTTP | `db` | `pending_migrations` | Top-level `status` |
| --- | --- | --- | --- | --- |
| DB reachable, every bundled web migration applied | 200 | `ok` | `0` | Queue-derived `healthy` / `degraded` |
| DB reachable, N web migrations missing | 503 | `ok` | N | `degraded` |
| DB reachable, ledger read fails/times out | 503 | `ok` | `null` | `degraded` |
| No usable DB configuration, failed/hung ping | 503 | `error` | `null` | `degraded` |

**Required secrets.** `SESSION_SECRET`, `DISCORD_CLIENT_SECRET` and
`DISCORD_BOT_TOKEN` must be present and nonempty (whitespace-only counts as
empty). If any is missing, `/up` answers 503 with top-level `status: degraded`
and `config: "missing"`, alongside the DB and queue fields above. The body never
names the secret; the Worker log line `Health check found required Worker
secrets missing.` lists the missing names only, never values. A ready Worker's
body has no `config` key. The Discord pair is presence-checked only: a wrong
value still reports ready and fails at sign-in. `SESSION_SECRET` additionally
enforces the documented strength floor (at least 32 characters, no
leading/trailing whitespace); a weak value answers 503 with
`config: "weak"` and a log line naming the requirement, never the value. A weak
`SESSION_SECRET` takes precedence over a missing Discord secret: when both hold,
`/up` reports `config: "weak"`, and fixing the weak secret can then surface
`config: "missing"` for the still-absent secret. Fix
by setting the secret (an Operator step
for staging/production), not by weakening the probe.

Queue-only degradation or `unknown` **still returns 200 when DB/schema is ready**:

| Queue ledger outcome | Top-level `status` when DB/schema ready | `queue.status` / measurements |
| --- | --- | --- |
| Read succeeds, `pending < 20` | `healthy` | `healthy`, measured values |
| `pending >= 20` (including `>= 100`) | `degraded` | `degraded`, measured values |
| Read rejects or reaches a server/response limit | `degraded` | `unknown`, all seven measurements `null`, `ready_wait_severity: unknown`, `detail: null` |
| No usable queue client/configuration | `degraded` | `unknown`, measurements `null`, `detail: "queue ledger is not configured."` |

The staging deploy smoke requires **HTTP 200 + `db:ok` + `pending_migrations:0`**
and the existing queue envelope, invoked as `node bin/smoke.mjs https://next.togetherweown.com --fail-on-ready-wait-critical`.
HTTP 503 (including pending migrations) fails the deploy. Queue-only `unknown` still
returns 200 from `/up` itself, but the staging smoke fails closed on a literal `unknown`
in `queue.status` or `ready_wait_severity` and on a `critical` `ready_wait_severity`;
flag-less production/rollback smoke only warns on `critical` and passes on `unknown`. A failed readiness smoke
requires a recorded, authorized staging schema/rollback action, not weakening the
probe or running migrations through `/up`.

Tests use offline fixtures or owned schemas on agent-testdb/CI Postgres. Authorized
staging E2E is allowed after verifying the staging target/binding; never use
production DBs or credentials for tests. The contract is [src/up.ts](../src/up.ts):

```bash
env -u DATABASE_URL -u CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_DB \
  npm run test -- test/up.test.ts test/deploy-smoke.test.ts \
    test/db-ping.test.ts test/runbook-diagnostics.test.ts
DATABASE_URL=postgres://agent_test@agent-testdb:5432/two_web_next \
  npm run test -- test/up-db.test.ts
```

Readiness shipped in [#111](https://github.com/TogetherWeOwn/two-web-next/pull/111)
([`ad22be7`](https://github.com/TogetherWeOwn/two-web-next/commit/ad22be7)); this section
matches main [`eed3c8b`](https://github.com/TogetherWeOwn/two-web-next/tree/eed3c8b8976986d6aeb7f97e1b656d7bbbaf85c7)
(2026-10-02). Source: [Drizzle migration log defaults](https://orm.drizzle.team/docs/drizzle-kit-migrate#applied-migrations-log-in-the-database).

`warn_at: 20` and `critical_at: 100` are reported thresholds; the implementation
has **no separate critical status**. `failed`, `delayed`, `reserved` or `total`
alone do not degrade health. `degraded + unknown` is lack of evidence, not DB
recovery, zero backlog or a drain gate. There is no last-known-good measurement.

Decided: unknown depth reports top-level `degraded` on HTTP 200 so dashboards
see blindness instead of health, joining the existing queue-only degraded
family. HTTP stays 200 because readiness is independent of queue
observability; the Tail uptime prober (200 + `x-two-origin`) stays green, so
this does not double with the direct `scheduled.failing` page, which remains
the paging signal for failed reconcile/prune runs (see
[runbook-alerts.md](runbook-alerts.md)).

Measurements from [src/jobs/postgres.ts](../src/jobs/postgres.ts):

- `pending`: `available_at <= statement_timestamp()` and no reservation. All
  availability/age expressions share the aggregate's statement-start clock,
  not the earlier timeout-setup transaction's `BEGIN` time. See
  [PostgreSQL current-time functions](https://www.postgresql.org/docs/current/functions-datetime.html#FUNCTIONS-DATETIME-CURRENT).
- `delayed`: future `available_at`; `reserved`: non-null `reserved_at`.
  These can overlap, so their sum need not equal `total`.
- `total`: live ledger rows; `failed`: cumulative failed-history rows, not a
  retryable transport backlog.
- `oldest_pending_age_seconds`: age from **creation**, not latest retry time;
  `null` when no pending rows (or when the entire read is unknown). Kept unchanged
  for parity: a due retry can have an old creation age but a short ready-wait.
- `oldest_ready_wait_age_seconds`: statement time minus the minimum current
  **`available_at`** among due, unreserved rows. Future-delayed and reserved rows
  are excluded, including stale reservations. Fractional seconds are preserved;
  `null` means no runnable ledger rows when the read succeeds, not zero on an
  unreadable ledger. No new schema or migration is needed.
- `ready_wait_severity`: additive operational indicator, **not `queue.status` or
  top-level `status`**. `healthy` when age is `null` or <=300 s; `warning` strictly
  >300 s through 1800 s; `critical` strictly >1800 s; `unknown` when the read is
  unavailable, unconfigured or times out. These age tripwires reuse the
  [48h watch specification](48h-watch-spec.md#queue-depth-and-db-errors), not a new
  pager policy or proof that any alert was delivered. Retained `failed > 0` alone
  never changes this indicator.

Ready-wait is **ledger eligibility age**, not proof of domain-claim eligibility
or Cloudflare consumer progress: the ledger is best-effort and a domain claim can
still fence a due carrier. Measuring health never resets `created_at`, expires
reservations, redrives jobs or discards failures. Investigate with the existing
[queue redrive runbook](queue-redrive-runbook.md), not by deleting old evidence.
Queue-only warning/critical/unknown remains HTTP 200 when DB/schema/config is
ready; staging deploy smoke fails closed on ready_wait_severity critical (S6,
--fail-on-ready-wait-critical), while production promote and post-rollback
smoke warn and pass; uptime/liveness acceptance are unchanged. This field
neither repairs the queue nor grants staging SQL/redrive or production deployment
permission; existing production approval gates still apply.

## Neon / Hyperdrive outage behavior

Do not remove the binding or inject an alternate credential to mask a configured
outage: **missing configuration is not the same as an unreachable database**.
Web stores, `/up` (DB/schema readiness and its queue slice) and jobs prefer
nonempty `DATABASE_URL`, otherwise `DB.connectionString`
([src/db/connection.ts](../src/db/connection.ts)), so `/up` measures the same
queue ledger the producers and consumer write. Jobs retain `HYPERDRIVE` only as a
legacy fallback when both are absent. A selected connection's construction/read
failure never tries another backend or credential. The removed `/db-ping`,
`/health` and `/healthz` routes are ordinary unknown paths (404), not diagnostics.
A successful public fallback is **not** evidence that private reads or writes are
available; do not relax their authentication, persistence or required-audit gates.
Never test production; staging E2E needs verified staging bindings.

The table describes the path that reaches the relevant operation; validation,
authentication, access gates or static asset handling can return earlier.
Uncaught non-database errors generally use the global **500 HTML** handler, including on event JSON routes. Member-read boundaries instead refuse failed reads with plain-text **503**; classified database-unavailable errors use the shared sanitized **503** response.
The [parity matrix](parity.md) is a historical snapshot; current source/tests
below, not its older `/up` row, define these outcomes.

| Route(s) | Configured database outage behavior |
| --- | --- |
| `/about`, `/faq`, `/rules`, `/privacy`, `/robots.txt`, `/.well-known/security.txt`, `/join` (GET) | Stay **200**, DB-free. |
| `/up` (GET) | **503** `db:error`, `pending_migrations:null`; queue becomes `unknown`. A reachable DB with unreadable/pending web migrations is also 503 (`db:ok`). |
| `/sitemap_index.xml` (GET) | Stays **200** with static entries; event lookup failure is caught. |
| `/discord` (GET) | Stays **302** to the invite, DB-free. |
| `/auth/discord` (GET) | With the app DB down, **302** to `/?n=signin_failed`, because the one-use journey is stored before the Discord redirect. Legacy `/auth/discord/redirect` stays DB-free and redirects to `/auth/discord`. |
| `/csp-reports` (POST) | Stays **204**, DB-free sink. |
| `/db-ping`, `/health`, `/healthz` (GET) | **404**, same as unknown paths; optional event suggestions tolerate DB failure. |
| `/` (GET) | Stays **200** with guest fallback on session-store setup/migration/read or rotation failure. Unavailable counts are omitted, events show the unavailable state, and failed featured reads are omitted. Missing DB also serves the guest shell. This does not prove an authenticated session or successful persistence. |
| `/auth/discord/callback` (GET) | With the app DB down before the one-use journey is consumed, **302** to `/?n=signin_failed`. A classified DB outage during session creation after a successful Discord exchange returns sanitized **503**; roster-write-only failure is caught. Invalid state or Discord exchange failure redirects **302** before persistence. |
| `/join/discord`, `/join/callback` (GET) | A classified DB outage returns the branded sanitized **503** before any Discord call. The throttle detects it on ordinary callbacks and `/join/discord`; non-error oversized callbacks instead use a read-only availability query with zero throttle spend before recovery; other uncaught join-store, attempt or session errors can be **500**. Discord exchange failure separately gives a **503** recovery page; missing DB uses no-op attempt/throttle stores. |
| `/auth/qa/:identity` (POST) | Enabled/authorized session failure from a classified DB outage **503**; other uncaught failures **500**; disabled/bad credential **404**. QA is never a production recovery mechanism. |
| `/logout` (POST) | Without a session cookie, **303** and cookie clearing even when the DB is down. With a session cookie, a store or revocation failure returns the shared sanitized **503** response (HTML, or JSON when negotiated, with `request_id`) and keeps the cookie, because the server row may still be valid. |
| `/logout/everywhere` (POST) | An absent or invalid bearer returns **303** and clears cookies without session-store access, even when the DB is down. A dead bearer confirmed by a successful lookup also returns **303**, clears cookies and revokes nothing. With a well-formed bearer, a store failure while resolving the member or sweeping sessions returns the shared sanitized **503** response (HTML, or JSON when negotiated, with `request_id`) and preserves cookies; server sessions may still be valid, so sign-out everywhere is not confirmed. |
| `/events`, `/events/past`, `/events.rss`, `/events.ics`, `/events/:key.ics` (GET) | Classified DB outages use the shared sanitized **503** response (HTML, or JSON when negotiated). A missing event DB returns plain-text **503** `Events temporarily unavailable`. Other uncaught failures use **500 HTML**. Invalid keys can be **404** before DB access. |
| `/e/:key` (GET) | Classified DB outages use the shared sanitized **503** response (HTML, or JSON when negotiated). A missing event DB returns the shared sanitized branded HTML **503**, or negotiated JSON **503** with `error: "db_unavailable"`; other failed reads are refused with plain-text **503** `Member data is temporarily unavailable.` Invalid keys can be **404** before DB access. |
| `/events.json` (GET); `/events` (POST); `/events/:key` (PATCH); publish/cancel (POST) | Classified DB-outage failures and missing event DB return **503 JSON**. Other uncaught failures use **500 HTML**. Auth gates can return **401/403** first. Post-commit enqueue failure leaves normal **201/200**. |
| `/events/:key/rsvp` (PUT/DELETE) | Classified DB-outage failures and missing event DB return **503 JSON**. Other uncaught failures use **500 HTML**; auth gates **401/403**. Honeypot decoys are DB-free **201/204**, not successful attendance. Post-commit enqueue failure does not change success status. |
| `/profile`, `/members/:user` (GET); member save (PATCH or form-override POST) | Session resolution and member-data read failures return sanitized **503**; classified DB outages during saves also return sanitized **503**, while other save failures return plain-text **500** `Could not save your profile.` Missing store **503**. Default required access-log failure replaces successful reads with **503**; guest **302**, non-member **403**. |
| Implemented `/admin` routes | Session resolution, admin reads and classified DB outages return sanitized **503**; missing resource DB and default required access-log failure also give **503**. Other uncaught admin-write failures use the global **500 HTML** handler; guest **302**, non-moderator **403**. |
| `/api/agent-events` (POST) | Shared web database (`AGENT_DB` when bound, else `DATABASE_URL`, otherwise `DB`): disabled **404**, enabled without any source **503**, service DB failure **500 JSON** `internal_error` (or **503** `ingress_unavailable` when the database is unreachable). No connection failover. Bot observation failure stays a typed unavailable result; post-commit write-back uses the same optional admin carrier. |

Sources: [src/http/session.ts](../src/http/session.ts), [auth routes](../src/auth/routes.ts),
[join routes](../src/join/route-start.ts),
[event routes](../src/events/kit-event-write-fetch.ts), [profile routes](../src/profiles/kit-write-route.ts) (gate in [the protected request handler](../src/http/protected-request.ts), saves in [`kit-write.ts`](../src/profiles/kit-write.ts)),
[admin guard](../src/admin/guard.ts), [admin routes](../src/admin/kit-serving.ts),
[access logging](../src/access-log.ts), [agent ingress](../src/agent-events/route.ts),
[error handler](../src/error-responses.ts). The homepage fallback is already present at
[`eed3c8b`, `src/index.tsx:271–277`](https://github.com/TogetherWeOwn/two-web-next/blob/eed3c8b8976986d6aeb7f97e1b656d7bbbaf85c7/src/index.tsx#L271-L277),
not conditional on an unmerged outage fix. Offline evidence:
[session/event failure fixtures](../test/home-events.test.ts),
[counts failure fixtures](../test/home-counts.test.ts) and
[DB-construction/featured failure fixtures](../test/featured-outage.test.ts).
These are local doubles, not deployed outage acceptance.

Shared human throttles and profile throttles fail open on store error; the shared
human throttle selects nonempty `DATABASE_URL`, then the `DB` Hyperdrive binding,
and never retries the other source after a connection failure. Optional
search-log/widget reads fail open but do not protect primary DB reads. Required
member-access logging always fails closed, with no setting to relax it, so
recovery never involves loosening it. Diagnose from redacted
platform errors/config metadata; a code rollback may help a code regression,
but cannot repair a Neon outage. Escalate
binding/DB recovery to the Director and authorized custodian; never credential-hop.

## Queue containment, drain and failed-job replay

**Current implementation gate:** [src/jobs/worker.ts](../src/jobs/worker.ts)
sends through the signed bot client (`botClientFor`). An environment without
`BOT_ENDPOINT_URL`, `BOT_KEY_ID` and `BOT_SHARED_SECRET` fails every bot job
terminally (`BotTerminalError`, a `queue.failing` alert, no bot request): queue
depth falling there means terminal failure, not successful draining. Check the
three bindings are present before resuming delivery or replaying real messages;
provisioning them is an Operator step. `event.cancel` is also opt-in on the bot
(`TWO_INTERNAL_ALLOW_EVENT_CANCEL`); without it a cancelled-event sync is a
definitive `action_not_allowed` refusal.

### Queue incident targets by environment (checked-in expectations, live readback required)

Checked-in expectations below are parsed from `wrangler.jobs.jsonc` (top-level
staging consumers, crons, owner and Tail Worker; `env.production` queues,
consumers, crons, owner and Tail Worker) and `wrangler.jsonc` (top-level
staging producers, `env.production` producers, Tail Worker and origin). The
web `env.production` only produces: both production consumers and both crons
are on the jobs Worker after the
[2026-12-04 handoff](production-jobs-handoff.md#production-handoff-record).
Readiness still reads the web Worker's `/up` (jobs has no fetch handler).
Confirm every target with authorized live readback before containment — `queues info`,
`consumer list`, `deployments status` and `GET /up` on the environment's
readiness origin. Worker Version promotions leave triggers as configured in
Cloudflare. If readback shows the web Worker as the live consumer owner, stop
and reconcile per [Production trigger reconciliation](#production-trigger-reconciliation-manual-domain-safe)
before any owner-sensitive step.
Production incident guidance never silently defaults to staging targets.

| Environment | Queues (checked-in) | Consumer/cron owner (checked-in) | Tail Worker (checked-in) | Readiness origin (checked-in) |
| --- | --- | --- | --- | --- |
| staging | `two-sync-event`, `two-internal-action` | `two-web-jobs` | `two-web-next-alerts` | `https://next.togetherweown.com` |
| production | `two-web-next-production-sync-event`, `two-web-next-production-internal-action` | `two-web-jobs-production` | `two-web-next-alerts-production` | `https://togetherweown.com` |

#### Staging (read-only metadata)

```bash
(
  set -euo pipefail
  # READ-ONLY: staging transport metadata, no mutation.
  npx --no-install wrangler queues info two-sync-event
  npx --no-install wrangler queues info two-internal-action
  npx --no-install wrangler queues consumer list two-sync-event
  npx --no-install wrangler queues consumer list two-internal-action
  npx --no-install wrangler deployments status --name two-web-jobs --json
  curl -sS --max-time 10 https://next.togetherweown.com/up
  # Tail paging source for staging: two-web-next-alerts.
)
```

#### Production (read-only metadata)

```bash
(
  set -euo pipefail
  # READ-ONLY: production transport metadata, no mutation.
  npx --no-install wrangler queues info two-web-next-production-sync-event
  npx --no-install wrangler queues info two-web-next-production-internal-action
  npx --no-install wrangler queues consumer list two-web-next-production-sync-event
  npx --no-install wrangler queues consumer list two-web-next-production-internal-action
  npx --no-install wrangler deployments status --name two-web-jobs-production --json
  curl -sS --max-time 10 https://togetherweown.com/up
  # Confirm live ownership from the readback. Reconcile if the web Worker
  # owns either consumer.
  # Tail paging source for production: two-web-next-alerts-production.
)
```

#### Gated containment and resume (both environments, no silent default)

For an authorized queue incident, contain delivery without deleting messages.
`ENVIRONMENT` is required and has no default: pass exactly `staging` or
`production`. The pattern fails closed on an unknown/mismatched target before
mutation, so production containment never silently defaults to staging targets.

```bash
(
  set -euo pipefail
  # GATED CONTAINMENT: authorized incident containment, not a test.
  : "${ENVIRONMENT:?set ENVIRONMENT to staging or production}"
  case "$ENVIRONMENT" in
    staging)
      QUEUES=(two-sync-event two-internal-action)
      UP_URL="https://next.togetherweown.com/up"
      OWNER="two-web-jobs"
      ;;
    production)
      QUEUES=(two-web-next-production-sync-event two-web-next-production-internal-action)
      UP_URL="https://togetherweown.com/up"
      OWNER="two-web-jobs-production"
      ;;
    *) echo "unknown ENVIRONMENT=$ENVIRONMENT; refusing to mutate" >&2; exit 1 ;;
  esac
  # Confirm live readback matches the checked-in matrix above before mutation:
  # queues info plus consumer list show OWNER as the single consumer,
  # deployments status names the live version, and GET "$UP_URL" shows the
  # expected origin. If live still shows two-web-next-production (transfer
  # pending), stop and reconcile triggers before any owner-sensitive step.
  # On any mismatch, stop; do not continue by pasting the
  # resume block.
  # REMOTE MUTATION: authorized incident containment, not a test.
  for q in "${QUEUES[@]}"; do npx --no-install wrangler queues pause-delivery "$q"; done
  # Remote transport metadata; ledger counts cannot replace it.
  npx --no-install wrangler queues info "${QUEUES[0]}"
  npx --no-install wrangler queues info "${QUEUES[1]}"
)
```

Pause is reversible but does not stop producers or the scheduled handler:
producers and crons continue and in-flight work may remain. Coordinate
producer/writer/cron holds separately per environment; retained messages
remain subject to Cloudflare queue retention. Do not purge, delete/recreate
queues, remove consumers, or disable cron by an unreviewed config change to
hide an incident. Per-environment downstream and readiness gates must clear
before any drain: staging reads `GET https://next.togetherweown.com/up` (HTTP
200 plus `db:ok`, `pending_migrations:0` and the queue envelope), the
implementation gate on `two-web-jobs` and quiet paging from
`two-web-next-alerts`; production reads `GET https://togetherweown.com/up`
with the same readiness shape, the implementation gate on
`two-web-jobs-production` and quiet paging from
`two-web-next-alerts-production`. After the implementation gate, holds and
downstream readiness are explicitly cleared, the approved drain starts by
resuming the **existing** transport. Resume is an owned-pause only: the same
incident owner that paused resumes, and records pause/resume timestamps,
owner, live version IDs and before/after queue info plus `/up` envelopes.

```bash
(
  set -euo pipefail
  # GATED RESUME: only after the above gates; NOT safe on today's stubs.
  : "${ENVIRONMENT:?set ENVIRONMENT to staging or production}"
  case "$ENVIRONMENT" in
    staging)
      QUEUES=(two-sync-event two-internal-action)
      ;;
    production)
      QUEUES=(two-web-next-production-sync-event two-web-next-production-internal-action)
      ;;
    *) echo "unknown ENVIRONMENT=$ENVIRONMENT; refusing to mutate" >&2; exit 1 ;;
  esac
  # REMOTE MUTATION: only after implementation, holds, downstream/readiness
  # and replay gates clear.
  for q in "${QUEUES[@]}"; do npx --no-install wrangler queues resume-delivery "$q"; done
)
```

Use transport backlog plus redacted delivery/failure evidence to judge draining.
Falling ledger depth is not proof of successful bot delivery: queue depth
falling under missing bot bindings means terminal failure, not a drain.
Cloudflare transport and the Postgres ledger are separate: inserting a ledger
row does not send, deleting a row does not drain, resetting `reserved_at` does not
release a transport reservation. Consumer ledger transitions are best-effort
and bounded; old messages without `jobId` are invisible to the ledger. Do not
age-delete old rows or clear unique locks as an outage workaround.

Production containment does not authorize replay, SQL inspection/probes,
credentials, migration or ownership changes. Queue preview and redispatch stay
staging-only, default-off and separately authorized per
[queue-redrive-runbook.md](queue-redrive-runbook.md#read-only-runtime-preview-disabled-until-separately-authorized):
production containment never grants preview, replay, discard, purge or delete
authority. Preserve all no-purge/no-delete behavior and every existing explicit
hold (deployment, receiver/HMAC, isolation and migration holds).

### Inspect failed history safely

`queue_failed_jobs` ([drizzle/1007_queue-ledger.sql](../drizzle/1007_queue-ledger.sql))
has `id`, `job_id`, `kind`, `key`, `reason`, `failed_at` only. It has **no payload
and no original bot idempotency key**. There is no repo replay script,
`queue:retry` command, or Wrangler message-send subcommand. The default-off staging preview at
`GET /admin/queue/failed/:id/preview` supplies read-only one-row advice, not replay
or discard authority; the guarded one-row re-dispatch at
`POST /admin/queue/failed/:id/redispatch` is the single operational apply path
for `replay` advice. Its activation, dedicated principal, audit and custody
prerequisites are in [queue-redrive-runbook.md](queue-redrive-runbook.md#read-only-runtime-preview-disabled-until-separately-authorized).
The sync-event library remains proved in `test/queue-replay.test.ts`. The operator
inspect-list-redrive loop over these rows lives in
[queue-redrive-runbook.md](queue-redrive-runbook.md) (proved in
`test/queue-redrive.test.ts`). Terminal jobs are
acknowledged, not sent to a configured dead-letter queue (none is configured).
Failed-row deletion is diagnostic cleanup, not a replay or a drain.

These bounded inspection commands target the test database only. Do not change
the connection to staging/production for a test/probe. Real incident data
inspection requires the authorized custodian and incident scope, not this drill:

```bash
env -u PGHOSTADDR -u PGSERVICE -u PGSERVICEFILE -u PGOPTIONS \
  PGHOST=agent-testdb PGPORT=5432 PGUSER=agent_test PGDATABASE=two_web_next \
  PGPASSWORD='' PGPASSFILE=/dev/null PGSSLMODE=disable \
  psql -X -v ON_ERROR_STOP=1 <<'SQL'
SELECT job_id, kind, key, available_at, reserved_at, created_at
FROM queue_jobs ORDER BY created_at, job_id LIMIT 100;
SELECT id, job_id, kind, key, reason, failed_at
FROM queue_failed_jobs ORDER BY failed_at DESC, id DESC LIMIT 100;
SELECT key, expires_at, expires_at > clock_timestamp() AS still_live
FROM job_unique_locks ORDER BY expires_at, key LIMIT 100;
SQL
```

For a replay request, preserve the failure row and open a bounded implementation
handoff to the Director with the original authorized message source, destination,
side-effect reconciliation and required replay tool. Do **not** reconstruct an
announcement/role action from a diagnostic key or fabricate an idempotency key.
The reviewed one-row library function (`reconcileFailedJob` in
`src/jobs/replay.ts`) recovers the event identity from the row key and returns
advice after checking dirty source, current-revision refusal and surviving
pending requests. The disabled runtime preview calls only that reconciliation
function inside a consistent read-only snapshot; it never executes the advice.
`replayFailedSyncEvent` reuses a due
pending request's key or mints a fresh one, then wraps the caller's raw queue
binding and ledger with `trackingQueue` so the new message records its ledger
job ID. Its single operational caller is the guarded one-row re-dispatch route
(`POST /admin/queue/failed/:id/redispatch`, documented in
[queue-redrive-runbook.md](queue-redrive-runbook.md#guarded-one-row-re-dispatch-disabled-until-separately-authorized)).
No CLI or other operational Worker caller wires replay; `discardFailedJob`
remains library-only with no operational route.
A later explicit replay requires fresh reconciliation and separate authority.
Only after confirmed recovery should separately approved history cleanup be
considered; this runbook intentionally provides no blind `DELETE`, fabricated
SQL replay, or live replay command.

Message contracts from [src/jobs/types.ts](../src/jobs/types.ts):

| Transport | W13 body fields |
| --- | --- |
| `two-sync-event` / `SYNC_EVENT_QUEUE` | `kind: "sync-event"`, `eventKey`, `idempotencyKey`, optional `jobId` |
| `two-internal-action` / `INTERNAL_ACTION_QUEUE` | `kind: "announcement"`, `action: { channelKey, body }`, `idempotencyKey`, optional `jobId` |
| `two-internal-action` / `INTERNAL_ACTION_QUEUE` | `kind: "role-assign"`, `action: { userId, roleKey }`, `idempotencyKey: null`, optional `jobId` |

Staging uses the transports above; production uses the same body fields on
its own transports (`two-web-next-production-sync-event` /
`SYNC_EVENT_QUEUE` and `two-web-next-production-internal-action` /
`INTERNAL_ACTION_QUEUE`). Never substitute one environment's transport for
the other.

The tracking producer supplies `jobId`; it is not the bot idempotency key.
W8 web/RSVP writes and cron use the same tracked W13 sync carrier. The first
attempt snapshots current status/action/payload/revision in `event_sync_attempts`;
retries and recovery keep that request's key and payload immutable. Later
mutations stay dirty until the pending request resolves, then use a new key.
Drafts/past rows do not start requests. Preparation alone is not a request:
first claims atomically recheck the current status/revision, synchronization and
same-revision definitive-refusal eligibility. A stale never-attempted snapshot
becomes `obsolete`, without a bot call or marking the event synced, even if its
preparation waited behind another identity's settlement. The pending slot is
then free for a newer eligible revision. Attempted requests retain their
immutable identity even if the event becomes past. Reconciliation selects those
attempted recovery candidates independently of eligibility to start a new
request, then checks their deadline and remaining budget before sending.

Sync carriers (including waiting deliveries) settle their ledger and ACK at 6
tries, before transport `max_retries: 10`. Internal-action carriers cap at 5.
Sync requests independently persist `request_attempts` and `next_attempt_at`:
claims durably set eligibility to null **before** bot I/O. Only a committed
result can reopen that fence: backoff (`10,60,300,900,3600`) or a usable bot Retry-After
above 0 selects the next absolute deadline (fractions round up, values above 86400
cap at 86400); any absent, zero or unusable Retry-After uses the backoff. An already-persisted wait
farther than 86400 seconds caps at 86400 before queue admission. A failed deadline write retries
that same Date (or exhausted null), never shorter generic backoff. If both writes
fail, the consumer carries the known remaining wait on that delivery, but the
request remains closed across new carriers and reconciliation. The old
300-second uniqueness TTL is not permission to send again. A concurrent carrier
waits 300 seconds without bot I/O; carrier exhaustion never clears the fence.

A worker lost after claiming, or unable to commit its result, cannot automatically
regain request eligibility. Preserve its key/payload/count and reconcile the
remote result in the bounded reviewed recovery below before committing an
appropriate deadline or settlement. This intentional fail-closed condition may
require operator recovery even before six requests; it avoids guessing a wait
shorter than a response that could not be saved. Ordinary transport retries
remain automatic when their backoff write commits. Reconciliation skips
legitimately delayed, null-fenced and exhausted requests even after lock expiry.

A carrier failure is **not** a resolved bot request. Transport loss or a failed
local completion retains a `pending` snapshot, even after all six automatic
request attempts. At that cap, automatic reconciliation pauses that request
(and newer revisions); its null `next_attempt_at` or exhausted count is an
explicit operator-recovery condition. Preserve the snapshot and failed ledger
history. A bounded, reviewed recovery must reconcile remote effects and renew
only the original request's budget/eligibility, **never** its key, action,
payload or revision. Preserve a positive `request_attempts` count: zero means
never attempted, not renewed budget. This runbook does not authorize a live reset or provide a
blind replay command. A `failed` snapshot instead means a definitive refusal:
automatic dispatch of that unchanged revision is suppressed; a meaningful
subsequent mutation is eligible. Retrying an unchanged refused revision likewise
requires an explicit reviewed operator action, not deleting history.

A definitive refusal first records its redacted reason as `terminal_reason` on
the still-`pending` attempt (terminal intent), then settles. If the intent note
itself cannot commit, the consumer reopens the claim to a due deadline and
retries released-only, so a healed redelivery re-derives the verdict instead
of waiting on the nulled claim. If settlement cannot commit, the row stays
live and redelivery re-runs settlement only — no bot call, no second alert —
backing off until the store heals. Past the app carrier budget an unsettled
intent redelivery raises a distinct `queue.failing` line (`terminal settlement
unavailable; ...`) per delivery — still no `failed` stamp and no ack — until
the store heals or the transport backstop drops the carrier; the pending row
then waits for operator recovery. The `failed` stamp and its single
`queue.failing` alert land only when settlement commits.

Best-effort successor checks/dispatch time out after two seconds. These timers
do not cancel SQL: ledger and lock traffic use pools separate from the handler,
so a blocked cleanup cannot starve the next message's snapshot/claim. Successor
SQL uses lazy per-operation pools (2-second connect, 5-second statement timeout,
1-second close), not the three pools closed when the consumer returns. The
production queue entry passes `ExecutionContext`; `waitUntil` preserves successor
settlement for at most 30 seconds without delaying ACK/handler return. Rejected
sends and late/failed ledger inserts compensate by their exact `jobId` with a
fresh usable pool, even after handler shutdown; no send starts after cancellation.
An already-started send accepted late retains its tracked row. A send unresolved
past that bounded lifetime, or a failed compensation, remains visible: do not
infer successful cleanup or delete rows by age. Reconcile transport evidence
before any reviewed operator correction; dirty revisions alone cannot remove
an orphan row.

Reconciliation holds its advisory single-flight lock throughout the pass, but
commits close/materialization in a shorter write transaction before queue I/O;
unrelated slow sends cannot retain recurring-parent row locks. Dirty revision
reconciliation remains the delivery backstop. Ledger/locks alone still do not
prove exactly-once remote effects. See [consumer error paths](../src/jobs/consumer.ts).

## Backups and restore drill

[bin/db-backup.sh](../bin/db-backup.sh) supports `backup`, `promote-weekly`,
`rotate`, `check` — **there is no `restore` subcommand**. `check` downloads
each manifest-listed archive and verifies its bytes against its digest receipt.
A legacy archive with no receipt in the manifest is reported `unverified` and
still exits zero; add `--require-verified` to fail on it. `check` does not
prove restorability or row counts.
The nightly backup workflow (`db-backup.yml`) was [removed with the old setup layer](https://github.com/TogetherWeOwn/two-web-next/pull/3520), so no backup runs on a
schedule now. It ran at `03:17Z`
and could skip green when `PLANETSCALE_STAGING_DATABASE_URL` is absent. Green/skipped is
not a successful backup. Its `branch` input changes the object prefix only:
`DATABASE_URL` still comes from `PLANETSCALE_STAGING_DATABASE_URL`; passing `main`
does not select a production connection. The `target` input selects the
connection: `production` reads `PRODUCTION_BACKUP_DATABASE_URL`, a read-only role.

The job binds the GitHub Environment named by `target` (`staging` for the
schedule and by default). GitHub enforces the `production` Environment's
`production-*` tag rule before the secret is readable and waits for required
reviewers if configured. Obtain operational approval before dispatching a
production dump, including when the Environment has only the tag rule.
A staging run never has `PRODUCTION_BACKUP_DATABASE_URL` mapped into any step.
Provision `PRODUCTION_BACKUP_DATABASE_URL` on the `production` Environment only.
A repo-level secret is readable by any job without that gate, so delete it there.
CI's Lint job runs `.github/scripts/workflow-environment.test.cjs`, which fails any
workflow job that reads a `PRODUCTION_*` secret without binding `production`.

For branch `staging`, the manifest is
`neon/staging-staging/MANIFEST.txt`, daily dumps are
`neon/staging-staging-<UTC>.dump`, weeklies append `-weekly-<UTC>.dump`
(see `docs/db-migrations.md` "Backups" for the full layout).
Retention on the scheduled staging run is newest 7 dailies + 4 weeklies:
manual dispatches skip the promote-weekly + rotate step, so production
archives are never promoted or pruned and need an approved manual rotate.
Member-data dumps belong **only** in
EU-jurisdiction `two-web-next-backups`, never `paperclip-backups`.

For an approved **operational backup**, not a test, the custodian injects the
intended `DATABASE_URL` and Cloudflare credentials. Do not paste/export a secret
value from a comment or switch to another URL if it fails. These remote commands
pin the approved bucket/jurisdiction and avoid inherited overrides:

```bash
(
  set -euo pipefail
  # REMOTE: only the authorized database and EU member-data destination.
  : "${DATABASE_URL:?Custodian must inject the approved backup connection}"
  unset PGHOSTADDR PGSERVICE PGSERVICEFILE PGOPTIONS
  export PGPASSFILE=/dev/null
  BACKUP_BUCKET=two-web-next-backups BACKUP_JURISDICTION=eu BACKUP_PREFIX=neon \
    WRANGLER_BIN= bash bin/db-backup.sh backup staging
  BACKUP_BUCKET=two-web-next-backups BACKUP_JURISDICTION=eu BACKUP_PREFIX=neon \
    WRANGLER_BIN= bash bin/db-backup.sh check staging
)
```

Do not run `rotate` against real archives without retention/deletion approval.
Do not run a real member-data restore into the agent test database. Recovery of
live data needs a separately authorized custodian, an approved private recovery
target, a preserved pre-recovery snapshot, writers/consumers held, source archive
identity/checksum and table-by-table counts, then a recorded binding/connection
switch and rollback. Never overwrite the sole database copy or treat a Worker
rollback as a data restore. Keep dumps inside approved EU custody and do not
attach them to evidence cards.

### Safe local drill (no R2, Neon, staging or production)

First exercise the actual backup script through the existing stub harness:

```bash
: "${PAPERCLIP_RUN_SCRATCH_DIR:?Use the run-owned scratch directory}"
TMPDIR="$PAPERCLIP_RUN_SCRATCH_DIR" bash ci/db-backup-selftest.sh
```

This tests upload/manifest proof, 7/4 retention, password hygiene and missing
object failure entirely locally. Its fake `pg_dump` payload is **not** a
Postgres archive; this is not a restore test. The following separate real
custom-format round-trip proves `pg_dump`/`pg_restore` on a synthetic fixture
schema only. It never dumps or drops the rest of `two_web_next`; it deliberately
stops if its schema already exists. Use an authorized test-container executor if
this workspace has no PostgreSQL clients/network access. No host installation
or alternative credential is implied.

```bash
set -euo pipefail
: "${PAPERCLIP_RUN_SCRATCH_DIR:?Use the run-owned scratch directory}"
export PGHOST=agent-testdb PGPORT=5432 PGUSER=agent_test PGDATABASE=two_web_next
export PGPASSWORD='' PGPASSFILE=/dev/null PGSSLMODE=disable
# Ignore inherited address/service/options; never use a fallback password file.
unset PGHOSTADDR PGSERVICE PGSERVICEFILE PGOPTIONS
DRILL_SCHEMA=runbook_restore_drill
ARCHIVE="$PAPERCLIP_RUN_SCRATCH_DIR/runbook-fixture.dump"
COUNTS_BEFORE="$PAPERCLIP_RUN_SCRATCH_DIR/runbook-counts-before.tsv"
COUNTS_AFTER="$PAPERCLIP_RUN_SCRATCH_DIR/runbook-counts-after.tsv"
# Do not overwrite another run's schema or fixture archive.
test ! -e "$ARCHIVE"
test "$(psql -XAt -v ON_ERROR_STOP=1 -c \
  "SELECT count(*) FROM pg_namespace WHERE nspname = '$DRILL_SCHEMA'")" = 0
psql -X -v ON_ERROR_STOP=1 <<'SQL'
CREATE SCHEMA runbook_restore_drill;
CREATE TABLE runbook_restore_drill.items (id integer PRIMARY KEY, label text NOT NULL);
INSERT INTO runbook_restore_drill.items VALUES (1, 'synthetic-one'), (2, 'synthetic-two');
SQL
psql -XAt -v ON_ERROR_STOP=1 -c \
  'SELECT count(*) FROM runbook_restore_drill.items' > "$COUNTS_BEFORE"
pg_dump -Fc --schema="$DRILL_SCHEMA" --file="$ARCHIVE"
pg_restore --list "$ARCHIVE" > "$PAPERCLIP_RUN_SCRATCH_DIR/runbook-fixture-toc.txt"
# Destructive only to the just-created fixture schema, whose contents are above.
psql -X -v ON_ERROR_STOP=1 -c 'DROP SCHEMA runbook_restore_drill CASCADE'
pg_restore --exit-on-error --no-owner --no-privileges \
  --dbname="$PGDATABASE" "$ARCHIVE"
psql -XAt -v ON_ERROR_STOP=1 -c \
  'SELECT count(*) FROM runbook_restore_drill.items' > "$COUNTS_AFTER"
cmp "$COUNTS_BEFORE" "$COUNTS_AFTER"
test "$(psql -XAt -v ON_ERROR_STOP=1 -c \
  "SELECT string_agg(label, ',' ORDER BY id) FROM runbook_restore_drill.items")" \
  = 'synthetic-one,synthetic-two'
psql -X -v ON_ERROR_STOP=1 -c 'DROP SCHEMA runbook_restore_drill CASCADE'
rm -- "$ARCHIVE" "$COUNTS_BEFORE" "$COUNTS_AFTER" \
  "$PAPERCLIP_RUN_SCRATCH_DIR/runbook-fixture-toc.txt"
unset PGPASSWORD
```

On any failure, stop and preserve private drill evidence; do not switch targets
or auto-drop an unexpected schema. Record which stages actually ran, tool
versions, fixture count `2 → 2` and content comparison. This drill does not prove
that a real R2 archive restores; only a separately approved recovery receipt can.

## Enable game reviews on the catalog

Verify the full catalog ledger through 1060, including the review retention
routine from [migration 1054](retention-ledger.md#game-review-retention-operations).
Serve the approved review disclosure in Privacy Policy Version 14 and the review
licence in Terms Version 2 with reviews off. Verify both documents in HTML and
Markdown. Use the same `Version 2 — Effective YYYY-MM-DD` line in both Terms
formats.

`GAME_REVIEWS_ENABLED` is an operator-owned setting. A merge never changes it on
the live web Worker. Follow the
[production release gate](operations/03_release.md#production-release-gate) to turn
it on, then probe the review route. The isolated catalog rehearsal and the catalog
release mode no longer exist.

Watch for 30 minutes. To undo the first enablement, put the old value back as the
release gate describes.

## Secret rotation pointer (procedure only)

> **Not tried on a real Worker yet.** Do the [trial](#try-the-rotation-on-a-preview-first)
> before the first production use, and record it in
> [#3781](https://github.com/TogetherWeOwn/two-web-next/issues/3781).

Route a suspected compromise to the Director/CISO immediately; CEO obtains the
owner-reserved approval before creation/deletion/rotation or exporting custody.
The authorized custodian records affected consumers and rollback/recovery plan,
updates the approved target only, coordinates paired web/bot HMAC credentials,
and verifies via approved local fixtures/metadata rather than live DB tests.
Never revive a compromised old secret merely to make a code rollback succeed, and never
set QA credentials on production. Credential refusal is a blocker, not a reason to hunt
for another.

This changes secrets on the production web Worker and replaces the old `provision_secrets`
path. `Deploy production` with `operation=rotate-web-secrets` deploys the head of `main` like any
deploy, with the new values in the uploaded version: same release gate, commit tag, 5% → 50% →
100% promotion, smoke and error-rate checks. Do not run `wrangler secret put` on this Worker:
it puts a new version live at once and strips the commit tag. Jobs Worker secrets have
[their own steps](production-jobs-handoff.md#least-required-secrets-operator-step-names-only).

It accepts only `ALERT_STOP_SECRET`, `DISCORD_BOT_TOKEN`, `DISCORD_CLIENT_SECRET`,
`GDA_API_KEY`, `GDA_API_URL`, `GDA_ENABLED`, `SESSION_SECRET`, `STEAM_WEB_API_KEY`,
`TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET`. To set the GDA key or turn GDA on, also set
`GDA_API_URL` to the production Game Data API origin. Setting a name for the first time can
turn its feature on, so meet that setting's requirements in [config.md](config.md) first. It
cannot remove a secret.

**Know the effect first**

- `SESSION_SECRET`: everyone is signed out. Until the promotion reaches 100%, a member who
  signs in again can be signed out again, because requests alternate between two versions.
- Discord, Steam, Twitch or GDA: if the provider ends the old value when it issues the new
  one, the feature fails until the promotion reaches 100%. If both can be valid for a while,
  revoke the old one afterwards.
- `DISCORD_BOT_TOKEN`, `STEAM_WEB_API_KEY`, `TWITCH_*`, `GDA_*` and `ALERT_STOP_SECRET` can
  also be on the production Jobs Worker. Put the new value there as well. Another service that uses the
  same credential needs it too.
- `ALERT_STOP_SECRET`: every stop, unsubscribe and confirmation link already sent stops working.
  New ones fail too while the production web and Jobs Workers differ. If price alerts are on:
  1. Set `ACCOUNT_PRICE_ALERTS_ENABLED` to `"false"` in `env.production.vars` of
     `wrangler.jobs.jsonc`, and ship it with a production deploy, as in
     [turn delivery off](jobs-handoff.md#turn-delivery-off). Deleting the Jobs copy of
     `DISCORD_BOT_TOKEN` is not enough: email goes on.
  2. Confirm the value on the active version of `two-web-jobs-production`. Then wait 15 minutes,
     because a pass that already runs keeps the old secret.
  3. Rotate as below. When the new value is live at 100%, put it on the Jobs Worker from stdin:
     `npx wrangler secret put ALERT_STOP_SECRET --config wrangler.jobs.jsonc --env production`,
     with the [log settings](jobs-handoff.md#set-rotate-and-read-back) for secret writes.
  4. Set the flag to `"true"` again and deploy. If the rotation failed, leave it `"false"`.

**Rotate**

1. Check that `main` is healthy and record the live version ID
   ([rollback pointer](#deploy-and-record-the-rollback-pointer)). After a leak, first ask
   everyone to stop merging to `main`, dispatching deploys and rerunning old runs until the
   rotation is green. Do not cancel the rotation once it is promoting: that brings the old
   value back.
2. Only one person at a time may do this. If `gh secret list --env production` already shows
   `PRODUCTION_WORKER_SECRET_UPDATES`, find out whose it is before you replace it. Make a new
   ID for this update with `date -u +%Y%m%dT%H%M%SZ`. Write it and the new values to a file
   with mode `0600` outside the checkout, for example
   `{"UPDATE_ID": "20260131T235959Z", "SESSION_SECRET": "<new value>"}`. Then store it in the
   `production` Environment:
   `gh secret set PRODUCTION_WORKER_SECRET_UPDATES --env production < <file>`.
   If an earlier rotation is not live at 100%, include every name that it set, each with the
   value that it must have now. The upload would keep the earlier rotation's value for a name
   that you leave out, so the run stops and lists the missing names.
3. [Tag the head of `main`](operations/03_release.md), with the `GH_TOKEN` that this needs, and
   start the run on that tag. Give the same ID and names, never a value. Several names go in one
   run, separated by commas:
   `gh workflow run deploy-production.yml --ref "$tag" -f operation=rotate-web-secrets -f update_id=<id> -f secret_names=SESSION_SECRET`.
   It waits behind queued deploys. It stops before the build if `main` has moved on or its
   `Check` is not green, if the ID or the names differ from the stored update, if the ID is
   not from the last 24 hours, or if a version that can still go live already used it. The names
   alone cannot show that you forgot to store the new values, so never reuse an ID, also not
   to retry the same values.
4. The run is green and its log says `changed web Worker secrets: <names> (<id>)`. Check `/up` and
   the version ID as after any deploy. Then try what uses the secret, for example a Discord
   sign-in: `/up` finds a missing or weak secret, not a wrong one.
5. Record the new version ID. After a leak it is the oldest version anyone may restore.
6. Remove the stored update: `gh secret delete PRODUCTION_WORKER_SECRET_UPDATES --env production`.
   Delete the file too.

**Go back**

A Worker version keeps the secrets it was uploaded with, so `wrangler rollback` to an older
version also brings back that version's secrets. A new upload keeps the secrets of the upload
before it, live or not. So while a rotation that was uploaded after the live version is not
live at 100%, every other deploy stops before the build. A rotation still runs if it sets every
name of the earlier one again, and it deploys `main` too. This also holds after a rollback past
an older rotation: the check reads every version that you can roll back to, not only the 10 that
`wrangler versions list` shows.

If a run says that the live version is not in Cloudflare's list, it cannot tell which secrets the
next upload would bring back. Put a version live that is in the list and has the right secrets,
[as for a rollback](#production). After a leak, take only a version from after the rotation. Then
start the run again.

- **The old value leaked:** never restore a version from before the rotation, also when
  another section or a log says to roll back. After a green rotation, rotate again with another
  new value, or merge a fix and start a deploy. After a failed one, also if it failed before
  the upload, follow [the leak recovery](#recover-a-failed-rotation-after-a-leak).
- **The old value is safe:** rotate again with the old value. For a faster stop, roll back to
  the version from step 1 first. Rotate back anyway, because the next upload has the new value.
  You cannot read the old value from Cloudflare. If nobody has it, use another new value.
  If the production Jobs Worker already has the new value, change it there too.
- **The promotion failed and the old value is safe:** the script tries to restore the previous
  version, with the old value. That can fail, so
  [check which version is live](#check-the-live-version) and roll back if traffic is split. Then rotate
  again, with the old value or a corrected one. Until then no other deploy runs.

### Recover a failed rotation after a leak

If the run failed before the upload, there is no version with the new value: step 2 says how
to go on. If it failed later, the script's own rollback puts the leaked value back at 100%, or
fails and leaves traffic split. A new rotation cannot repair a split: it uploads its version
and then stops with
`refusing: latest production deployment is not a single-version 100% deployment`. Do not run
`wrangler rollback`. Move forward to the rotated version instead.

1. **Hold.** Ask everyone to stop merging to `main`, dispatching deploys and rerunning old
   runs. Cancel the `Deploy production` runs that are waiting. Do not cancel an active one,
   although [Emergency stop](#emergency-stop) allows that: its own rollback would put the
   leaked value back at 100%. Wait until it ends. If the provider can revoke the leaked
   value, revoke it now.
2. **Find both versions.** `npx --no-install wrangler deployments status --name two-web-next-production --json`
   shows what is live. `npx --no-install wrangler versions list --name two-web-next-production`
   shows the rotated version: its message starts with `rotate-web-secrets <id>`, with the ID of
   this rotation. Trust no other version, unless you know that it was uploaded with the new value.

   Use the same credentials as the deploy script for the gated switches below. Check migration
   completion and schema compatibility before using an uploaded version. During the trial split,
   recovery can report an unclear decision. Finish with the gated 100% switch. Even on a nonzero
   exit, check deployment status before continuing: a lost reply can hide a live switch.

   **If no version has this ID,** the run failed before the upload, for example in the release
   gate or the build. It moved no traffic, so a leaked value that was live still is.
   Steps 3 to 5 need a rotated version, so do this instead:
   - Keep the hold. Do not start `operation=deploy`: it can pass and ship the leaked value again.
   - Fix the cause. If the log shows `production / apply` but no
     `Post-check: zero pending web migrations.` line, first follow
     [Migration rollback and recovery](#migration-rollback-and-recovery). For a code problem,
     merge only the fix.
   - Start again at step 2 of **Rotate**, with a new ID. If that run is green, go to step 6. If
     it fails, or traffic was already split, come back to this step with the new ID.
3. **Test the rotated version.** Set `share` to the percentage that the old version has now, or
   to 95 if it has 100. Never set it higher.

   ```bash
   leaked=<live-old-version-id> share=<percentage> safe=<rotated-version-id>
   node ci/traffic-gate.mjs production --rotation-from "$leaked" -- npx --no-install wrangler versions deploy "$leaked@$share" "$safe@$((100 - share))" --env production --name two-web-next-production --yes
   node bin/smoke.mjs https://togetherweown.com --allow-indexable --version-override "two-web-next-production=\"$safe\""
   ```

   The smoke does not repeat the error-rate check. If the failed run's log says
   `verdict=fail`, the rotated version does not work: go to step 5. Only whoever leads the
   incident may decide to use it anyway.
4. **If that smoke passes, give it all traffic, and verify.**

   ```bash
   node ci/traffic-gate.mjs production -- npx --no-install wrangler versions deploy "$safe@100" --env production --name two-web-next-production --yes
   npx --no-install wrangler deployments status --name two-web-next-production --json
   node bin/smoke.mjs https://togetherweown.com --allow-indexable --expected-version-id "$safe"
   ```

   The status must show only the rotated version, at 100%. The smoke must pass: it uses ordinary
   traffic. Try what uses the secret too. If one of these fails, do not go back: do step 5.
5. **If the rotated version does not work,** keep the traffic as it is and fix the cause. For a
   code problem, merge only the fix. Do not start `operation=deploy` for it: while the rotated
   version is not live at 100%, it stops before the build. Start a rotation of the same names
   with a new ID instead, also for a code fix. What happens next depends on the traffic:
   - **Only the rotated version is live, at 100%:** the leaked value is out of use. The new
     rotation runs as usual, and its rollback returns to the rotated version. When it is green,
     go to step 6.
   - **Only the old version is live, at 100%:** the leaked value is in use. The new rotation runs
     as usual. If it fails, start again at step 1.
   - **Traffic is split:** the leaked value is in use. The new rotation uploads and then stops with
     the message above. That is expected: go back to step 2 with the version of the new ID.

   For `SESSION_SECRET` no provider can revoke a leaked value. While it is in use, whoever leads
   the incident decides whether to do step 4 at once and accept a broken site.
6. **End the hold** only after step 4 passed, or a new rotation from step 2 or 5 was green. The
   next deploy and its automatic rollback then start from the rotated version. Finish with
   steps 5 and 6 of **Rotate**. The Tail and Jobs Workers get the new commit with the next
   deploy.

### Try the rotation on a preview first

Label a pull request `preview`. In its checkout, with the staging Cloudflare credentials, run
this with a file that holds made-up values for `SESSION_SECRET` (32 characters or more),
`DISCORD_CLIENT_SECRET` and `DISCORD_BOT_TOKEN`. A preview starts without them, so its `/up`
says `"config":"missing"`. `<preview-worker>` is `ts-two-web-next-pr<n>`.

```bash
url=<preview-url>; tag="$(git rev-parse HEAD)-0-1"
npm run generate:first-party && npm run build --prefix web
node ci/preview-config.mjs web/wrangler.staging.jsonc web/wrangler.preview.jsonc <preview-worker> "$url"
npx wrangler deployments status --name <preview-worker> --json   # note the current version ID
npx wrangler versions upload --config web/wrangler.preview.jsonc --env="" --tag "$tag" --secrets-file <file>
npx wrangler versions deploy <new-version-id>@100 --name <preview-worker> --yes
curl -s "$url/up"
```

1. `/up` no longer has `config`, and `revision.commit` is the commit.
2. Run `npx wrangler rollback <first-version-id> --name <preview-worker> --yes`. `/up` says
   `"config":"missing"` again: the older version brought its own secrets back.
3. Upload without `--secrets-file` and deploy that version. If `/up` has no `config`, the
   upload took the new values from the upload before it, although that one was not live.

4. Split the traffic with `npx wrangler versions deploy <first-version-id>@95 <new-version-id>@5
   --name <preview-worker> --yes`, then deploy `<new-version-id>@100`. `deployments status` shows only
   that version, and `/up` has no `config`: the recovery after a leak works.

Remove the label to delete the Worker, and delete `web/wrangler.preview.jsonc`.

## About edge cache

The About edge Worker uses default placement and forwards cache misses to the
Kit Worker through `ORIGIN`. Its Cache API entries are local to each Cloudflare
location and expire after 60 seconds. The Worker serves the original Kit HTML,
CSP and robots policy with a fresh request ID and `Cache-Control: private, no-store`.
It bypasses cookies, authorization, GPC, conditional and range requests,
prefetches, and URLs or representations outside the exact HTML GET.

For acceptance, build the candidate with `about_edge_build=true` (the
`xfs-qualification.yml` workflow was [removed with the old setup layer](https://github.com/TogetherWeOwn/two-web-next/pull/3520)). Deploy the artifact's `kit/_worker.js` with
`assets/` as `ASSETS` in an isolated `ts-two-web-next-<key>-kit` Worker.
Set IAD placement and `APP_URL` to the isolated edge Worker's origin. Omit
route-family flags and data bindings. Deploy the bundled edge entry as
`ts-two-web-next-<key>-edge`, set the same `APP_URL`, bind `ORIGIN` to the Kit
Worker and bind `CF_VERSION_METADATA` to Worker version metadata. Enable
`workers.dev` for the two test Workers and delete both after recording the
proof. Keep the Kit version fixed for the lifetime of the test site. Use a
fresh site for a different Kit artifact so old fills cannot enter its cache.

Run `node ci/fixtures/kit-about-edge-proof.mjs <edge-origin>` against a fresh
deployment. Upload a fresh edge version before the TTL expires and pass the
previous `documentHash` and `warmColos` as the second and third arguments. Expect
a cold miss and warm hit with the same hash in a previously warm location. A
new edge version makes every old key unreachable across all locations.
A production rollout requires protected deploy, route and rollback workflows
that coordinate the Kit version with the edge cache namespace.

## Deals edge cache

`edge/deals-worker.ts` reuses the About edge pattern for the signed-out `/deals`
hub and `/deals?store=<slug>` pages. Cache API entries are local to each
location, keyed by URL and edge version, and live at most 60 seconds. The origin
grants the TTL in `x-two-deals-edge-document` only to the fixed-header fill. The
grant shrinks to one second before the soonest offer `valid_until`, or before an
older quote that supplies a discount expires, and is withheld near expiry. Offers
that a quote keeps off the page count too, because they return when the quote
expires. So a cached page does not show an expired offer or discount, or miss a
returning offer. A page rendered while the price service was unavailable can stay
cached for up to 60 seconds, and a Kit-only deploy or flag change does not clear
entries before they expire. Responses carry `Cache-Control: private, no-store`
and `x-two-deals-cache: HIT|MISS`.

The Worker bypasses the cache for any cookie, authorization, GPC, conditional,
range or prefetch header, any method but GET, and any query other than one
`store` slug: the `?out=` redirect, `?view=games` and `?price=free` all go
straight to the origin. It never stores a `Set-Cookie`, `Location`, nonce-CSP,
unexpected-`Vary`, non-host-robots or non-200 response.

Qualify as in [About edge cache](#about-edge-cache), bundling with
`npx wrangler deploy --dry-run --config edge/wrangler.deals.jsonc --env=""`. Compare MISS and
HIT bodies and headers against a cookie-bearing request.

Rollback is one step: remove the `togetherweown.com/deals*` route from the edge
Worker. Traffic reaches the Kit Worker directly with the same document; cached
entries expire within 60 seconds and need no purge.
