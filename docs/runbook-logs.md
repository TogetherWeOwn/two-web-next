# Request correlation in Workers Logs

The HTTP middleware emits one single-line JSON `http.request` record for each
request dispatched to Hono. It runs outside the security-header middleware and
mounted routers, so redirects, denials, 404s, handled 500s and downstream response
replacements have the same log/header contract. When a Kit feed or search
indexing binding is enabled, the Kit dispatcher emits the same record using
the registered route and the request ID sent in the response.

```json
{"event":"http.request","request_id":"0123456789abcdef-LHR","method":"GET","route":"/e/:key","status":200,"duration_ms":12.34,"colo":"LHR","error_class":null,"build_sha":"0123456789abcdef0123456789abcdef01234567","release":"0123456789abcdef0123456789abcdef01234567"}
```

## Find a request

1. Ask for the response's **`x-request-id`** and approximate time, not a cookie,
   Authorization header, OAuth callback URL or Discord identity. The header is
   a validated Cloudflare Ray ID (`cf-ray`), or a generated ULID when no valid
   Ray ID is available. Client `x-request-id` input is ignored. The generic 500
   page, the 429 rate-limit page, and the database-outage and maintenance 503
   pages show the same value as their **Support reference**, so a member can
   copy it without developer tools. The 429 and 503 JSON envelopes carry it as
   `request_id`. The join-flow recovery page shows the same value as its **Support reference**.
   The Hotzones bad-season (400) and unknown-signal (404) pages and the member
   board's rejected-filter (400) page show it too.
2. Open **Cloudflare dashboard → Workers & Pages → two-web-next → Observability**.
   Choose a time window around the report and the correct deployed Worker.
3. Search the log message for the exact ID (for example,
   `0123456789abcdef-LHR`). These console records are serialized JSON strings;
   use the message/text **contains** filter rather than assuming a custom
   `request_id` field is indexed. If the dashboard exposes the parsed key,
   `request_id` **equals** the ID is also sufficient.
4. The `http.request` record gives the method, registered route pattern,
   final status, wall-clock `duration_ms` and edge colo (`null` locally).
   Unknown URLs use `unmatched`; URL parameters and query strings are absent.
   Every structured record (`http.request`, `error.alert`, `queue.failing`)
   also carries `build_sha` and `release`: the deploy commit parsed from the
   Worker Version tag (`null` where no `version_metadata` binding exists, as
   locally). A valid Worker ID appears in `worker_version_id`. `http.request` uses an allowlisted `error_class`, `HTTP_<status>` for other HTTP errors, or `null` for ordinary success. A `stack`, when present, contains only bundle filenames and numeric positions.
   Filter on `status >= 500` for HTTP server errors and `build_sha` to distinguish deploys.
5. Search the same ID across `error.alert` and `queue.failing` records to connect
   an HTTP failure or a later queued failure with the request that produced it.
   Error alerts still mute duplicate exception-class/route fingerprints for
   five minutes per isolate. A muted alert does not suppress the request log.

Queue payloads carry an optional `requestId`; request-produced jobs preserve it
through retries and terminal failure alerts. Old messages and scheduled jobs
may have no originating HTTP request ID. Do not interpret a missing ID as a
successful job. The W8 event-sync carrier and W13 queue-ledger carrier both
propagate it; it is not a deduplication key and does not change job execution.

## Steam popularity sampling

For stale Global ranks on Games, filter Workers Logs on the active
[production cron owner](production-jobs-handoff.md) for `event = "steam_popularity"`.
Each enabled ten-minute run logs once. Locate it by `scheduled_time_ms`. If the
handler rejects, match the separate `Catalog job failed.` warning by `invocation_id`.
Unavailable Steam responses and failed block checks warn in the summary.

`no_work` means neither poll found due apps it could lock. `provider_backoff`
covers Steam 429s and active shared blocks. `budget_denied` covers refusals without
a block. These outcomes and `run_window` take precedence over `samples_committed`
when work is deferred. `no_change` marks zero changed rows after polling.
`partial_failure` means the same run observed a failure and committed samples.
`failed` means it observed a failure and recorded zero committed samples.

Player and review counts are capped at 360 and 60 respectively, with up to
5,000 rows pruned. Poll durations overlap. Use the run's `duration_ms` for total
elapsed time and each poll's `committed` count for writes acknowledged by Postgres.

## Official-store price sync

Select the active cron owner in Workers Logs. Staging uses `two-web-jobs`.
Production uses `two-web-next-production` until the
[Jobs handoff](production-jobs-handoff.md), then `two-web-jobs-production`.
Deals sync is enabled on staging. The job runs every ten minutes where
`DEALS_HUB_ENABLED` is `true`.

Filter `event` for `deals.sync.run` across all log levels. Inspect the latest
observed summary by `scheduled_time` (UTC epoch milliseconds), regardless of
its `committed` count.
Use the latest summary with `committed > 0` as the freshness baseline. The
records use warning level if writing at info level throws. A run can finish
with Cloudflare outcome `ok` when a store failed because catalog job rejections
are isolated from the shared scheduled handler.

| Run `outcome` | Meaning |
| --- | --- |
| `committed` | At least one store committed prices and every enabled official store finished without error. |
| `empty` | Zero prices committed and zero stores failed. `stores_configured: 0` means no official store was enabled. |
| `partial_failure` | At least one store failed and at least one finished. `committed` can be zero if the stores that finished had no accepted writes. |
| `all_failed` | Every enabled official store failed. |

Use the summary's `run_id` to find the corresponding `deals.sync.store`
records. The ID is unique to an invocation, including a replay of the same
scheduled time. Filter `$workers.requestId` for the Cloudflare invocation
record and any other logs from that invocation. Each run emits up to three
store records, one per enabled key
from `humble-bundle`, `steam`, and `2game`. `fetched` counts prices returned by
the feed loader and `committed` counts prices accepted by the completed
transaction. A store with `outcome: empty`, positive `fetched`, and zero
`committed` had prices to write but the write accepted none. Compare
`committed` by `store` across successive scheduled times to find a feed that
stopped refreshing. Records contain only the fixed labels, counts, run ID and
the summary's schedule and validated release fields.

For `partial_failure` or `all_failed`, the same Workers Logs invocation also
contains `Catalog job failed.` with `job: deals`. When invocation sampling is
enabled, as on the production Jobs Worker, a missing invocation can be a
sampling gap. If an invocation is present without a summary, check the
catalog warning for a setup or store-selection failure and confirm the flag.
The next scheduled run uses the existing cadence and retry behavior.

## Game Data API reads

In production Web Worker logs, search for the response's `x-request-id` and
the `gda_read` event. Its `route` is `/games/:slug`, `/deals`, or `/deals.md`.
Read `game` for the metadata mismatch labels or failure reason, and `deals`
for the counts by Steam price label or failure reason. A request that skips
the Game Data API, including when `GDA_ENABLED` is off, has no `gda_read` event.

## Kit readiness span

Each Kit `GET` or `HEAD` to `/up` that runs readiness adds one `health.span`
event to Workers Logs. Search for the response's `x-request-id` to find both
`health.span` and `http.request` on the same Worker. The span carries the fixed
route `/up`, the request ID, elapsed readiness time in `duration_ms`, and one of
three outcomes: `ok` for HTTP 200, `unavailable` for HTTP 503, or `error` for an
unexpected throw. Use the paired HTTP record for the response status and build.
The span contains only those fields and the event name. Look up `health.span`
in Logs. The production apex also samples native Cloudflare Traces at 10% with
query strings removed. When a trace was sampled, use the response's `CF-Ray`
to find it.

Verify a healthy request on production and exercise the 503 path against an
isolated fixture. Check one UTC day of ingestion through Cloudflare
Observability against the site's allocation. Count `health.span` events over
the same window to distinguish readiness traffic from total Worker ingestion.

## Kit Games browse duration

On `two-web-next-production`, find the existing `http.request` event for route
`/games` using the `x-request-id` or Support reference from the response.
See [Find a request](#find-a-request) for the Workers Logs message filter.
Kit requests that attempt the browse read add one `games_browse` object.

| Field | Meaning |
| --- | --- |
| `duration_ms` | Elapsed time acquiring the catalog database handle and loading the page of game cards, rounded to hundredths of a millisecond and capped at `60000` (60 seconds or more). |
| `outcome` | `results` if the read returned cards, `empty` if it returned none, or `failure` if acquiring the handle or reading the list threw. |

Compare `games_browse.duration_ms` with the outer `duration_ms` on the same
event. A large browse share points to the catalog read. A small share on a
slow request points to other work, including price enrichment and rendering.
Use the outer `status` for the HTTP outcome. An empty later page can return
404, and a request can fail after a successful browse read.

Requests rejected or redirected before the read omit `games_browse`. Existing
Workers Logs sampling applies. The object contains only the two fields above.

## IGDB catalog drain

On the Jobs Worker, filter Workers Logs on `event = catalog.igdb.drain`.
Use the record's `$metadata.requestId` to find its scheduled invocation in the
same Worker and time window. The enabled IGDB job emits one result after the
drain settles on the ten-minute cron. Each count covers only that batch.

| Outcome | Meaning |
| --- | --- |
| `empty` | No eligible queue rows were due. |
| `blocked` | Work was due, but pacing, lease contention or unavailable rows prevented a batch. Look for an earlier `rate_limited` result to identify provider backoff. |
| `hydrated` | The transaction committed one or more game updates. |
| `no_matches` | The provider returned no usable records for the selected games. |
| `rate_limited` | Twitch or IGDB returned 429 and the transaction committed provider backoff. |
| `deferred_failure` | The batch failed and the transaction committed its one-hour retry schedule. Logged at warning level. |

`selected` is the number of games selected for the batch, up to 20.
`hydrated` is the number of game rows updated and committed. `deferred`
counts queue rows moved to a later retry by this batch, including games
missing from the provider response. A 429 delays the drain via its shared
pacing state, so it leaves `deferred` at zero.

The result carries only the event, outcome and three counts. Errors that
prevent a drain from settling still use the Jobs Worker's class-only catalog
warning. An invocation with the IGDB flag off emits no drain result.

## Apex traces and rollback

Jobs keeps automatic Traces disabled because Discord delivery uses identifiers
in fetch URL paths. Sampled apex spans can include the signed-in member's
Discord ID from guild joins or role lookups, and their SteamID64 from a Steam
sync, as disclosed in the [privacy policy](https://togetherweown.com/privacy).
After the first deploy, check one sampled Steam sync span for the SteamID64.

Cloudflare stores the Worker observability profile outside Worker versions, so
a traffic rollback does not revert it. After any rollback, read back the apex
observability profile in the Cloudflare dashboard or settings API, and confirm
it matches `wrangler.jsonc` before declaring recovery complete.

## Deals read timing

The Kit offer listing at `/deals`, including store listings, adds a
`deals_read` object to its existing `http.request` record after a completed
catalog read.

| Key | Meaning |
| --- | --- |
| `local_ms` | Wall time to open the catalog handle, read offers and project them for the page |
| `upstream_ms` | Wall time for the optional Game Data API price lookup and its offer selection, including fallback handling |
| `outcome` | `local_only` when no lookup ran, `upstream_success` when every attempted lookup supplied a usable quote or ended-sale decision, or `upstream_fallback` when any attempted lookup kept the local offer or the upstream read failed |

The phases are in milliseconds, rounded to hundredths and capped at 60,000.
A missing timing means the phase was skipped or its clock reading was unusable.
The directory view and outgoing offer redirects use separate read paths. The
outer `duration_ms` still covers the full request. The payload is limited to the
outcome and the two timings, with the existing Workers Logs sampling.

After deployment, make one ordinary anonymous `GET /deals` on
`https://togetherweown.com`. Record the UTC time, HTTP status and
`x-request-id`. Search saved Workers Logs for that exact ID on
`two-web-next-production` and confirm the `http.request` row has status 200,
route `/deals`, the deployed release and a `deals_read` outcome with its
expected timings. Use offline fixtures to exercise the other outcomes and
check the event for sensitive bytes.

## Community game-stat snapshot refresh

When the catalog is enabled, the ten-minute cron emits one
`game_stats.refresh` record for the Community owned and played-this-month
snapshot transaction. In Workers Logs, select the Worker that owns the
cron. Use `two-web-jobs` in staging and the [production jobs handoff runbook](production-jobs-handoff.md)
to identify the current production owner. Search the log message for
`"event":"game_stats.refresh"`. Match a cron slot by `scheduled_time_ms`
(UTC epoch milliseconds) and distinguish repeated invocations by the generated
`run_id`. The logged `duration_ms` is wall time from handler start through
client cleanup. The Workers clock advances only across I/O, so it measures
database waits and can read `0` when the run fails before any I/O.

| Outcome | Meaning |
| --- | --- |
| `committed` | Postgres acknowledged a transaction that wrote snapshot rows. A privacy-suppressed value can still be committed. |
| `empty` | Postgres acknowledged the transaction with zero rows written. This covers an empty eligible catalog and upserts skipped in favor of a newer snapshot. |
| `failed` | The run ended before a commit acknowledgment. Check `failure_phase` for `configuration` or `transaction`. |

`failure_phase` is null on ordinary completion. A `cleanup` warning
preserves the acknowledged outcome if closing the client fails. The record
contains only the six named fields. Expect it only for enabled jobs on the
ten-minute schedule. Check adjacent cron slots when investigating stale blocks.

## Staging calendar phase attribution

Anonymous Hono `GET /events` requests with the exact configured staging
`APP_URL` (`https://next.togetherweown.com`) add one `calendar_phase_ms`
object to the existing final `http.request` event. Request host and QA token
presence do not enable it. HEAD, other routes, resolved signed-in sessions,
production and other environments retain their existing log shape. Admission
is timed before session resolution; early admission failures can therefore
carry that phase without resolving a session.

Use the event's existing `request_id` and `release` to correlate these finite,
nonnegative monotonic wall times, in milliseconds:

| Key | Existing work measured |
| --- | --- |
| `public_read_guard` | Awaited public-read admission guard |
| `calendar_model` | Complete calendar page-model load, including its fallbacks and search recording |
| `canonical_read` | Initial canonical pipeline: published games, optional jump rank, parallel upcoming/past reads |
| `discord_snapshot` | Discord source's upcoming snapshot call (including its existing cache/fallback behavior) |
| `discord_dedupe` | Persisted Discord-ID read only. On a plain page-one render it can overlap `canonical_read` (since #3237); the synchronous transient filtering after it is untimed |
| `render_cache` | HTML render and existing eligible anonymous-cache body buffering/settlement; HTML render only on a cache hit |

The object has at most these six keys. Missing means not observed, skipped or
unmeasurable, **not zero**. A cache hit omits model phases. A rejected phase
records only if its clock readings are usable; an unfinished peer is not
awaited merely to complete diagnostics. Snapshots do not acquire late phases.
Branch durations overlap: **never sum them as total latency**. The unchanged
outer `duration_ms` includes other request work; a calendar-grid month's
additional read, for example, belongs to model total, not the initial canonical
branch. These observations alone prove neither a root cause, a latency
improvement nor recovery.

No query values, SQL, payloads, session/member identifiers or arbitrary labels
enter this object. It adds no response header, endpoint, reads, cache bypass or
refresh. Clock failure must not change the original result or rejection.
Fixture-only check (no live access):

```sh
env -u DATABASE_URL -u BOT_DATABASE_URL -u LEGACY_DATABASE_URL \
  -u AUDIT_IMPORT_TEST_DATABASE_URL \
  npx vitest run test/calendar-phase-timing.acceptance.test.ts
```

Rollback is a normally reviewed revert of this diagnostic source addition;
there is no diagnostic data/schema/configuration state to undo.

## Kit game detail timing

In Workers Logs, filter `http.request` by `route = "/games/[slug]"` and use
the response's `x-request-id` to find its `request_id`. For a slow request,
compare `duration_ms` with `game_detail_phase_ms` on the same record.

| Key | Work measured |
| --- | --- |
| `catalog` | Database connection and catalog lookup, including cached rank and Steam store reads |
| `game_data` | Game Data API enrichment, including offers, optional prices and Global rank |
| `reviews` | Review section load, including its session check |

Each value is a wall time in milliseconds capped at 60,000. Concurrent reads
can overlap, so compare them individually with the overall request time. A
missing key means the phase was skipped or had no completed measurement. HEAD
skips `game_data`. The timing object contains only these fixed
keys and numeric durations and follows the existing HTTP log sampling.

## IGDB image proxy latency

Filter the existing `http.request` events by the registered route
`/igdb-images/:size/:filename`. Admitted proxy requests add `igdb_image`
with the fields below.

| Field | Outcomes | Elapsed time in `duration_ms` |
| --- | --- | --- |
| `igdb_image.cache` | `hit` for a usable cached image, `miss` for an absent or unusable entry, `error` for a Cache API open or lookup failure | From cache open through lookup or failure |
| `igdb_image.upstream` | `ok` for a usable image response, `not_found` for an upstream 404, `error` for a failed fetch or unusable response | From fetch start until response headers or fetch failure |

A hit has only the cache field. A miss shows whether the wait was in cache
lookup or upstream response time. Background cache writes and response body
transfer are outside these timings. Validation refusals omit `igdb_image`.
A failed compact cover (`t_cover_small_2x`) is logged with status 307,
because it redirects to the large cover, and `error_class` null. Find it by
`igdb_image.upstream` `not_found` or `error`, not by a 4xx or 5xx status.
The fields carry fixed outcomes and elapsed milliseconds. Use the existing
`request_id`, `colo` and `release` to correlate events.

## Sync-event retry-cause diagnostics

The queue consumer emits one `sync retry classified` warning per
delivery at the retryable refusal/transport boundary, before the retry deadline
is persisted (`src/jobs/consumer.ts`, via `projectSyncRetryDiagnostic` in
`src/jobs/sync-retry-diagnostic.ts`). The same narrow projection is retained
through retry-result persistence failure into the terminal `queue.failing`
source alert; see [request-log queries](#find-a-request) for correlation and
the [alert runbook](runbook-alerts.md#sync-event-retry-cause-diagnostics) for
the paging side. These fields describe only the current delivery: they do not
control retries (the bot's `retryable` flag and backoff still decide), and a
waiting or already-exhausted claim carries no new observation.

| Field | Meaning and safe values |
| --- | --- |
| `sync_retry_class` | `BotFailure` (a retryable bot refusal), `BotTransportError` (no usable bot result), or constant `unknown` for malformed diagnostic input |
| `sync_retry_code` | Refusals only (`BotFailure`); every other/missing/malformed code becomes `unknown` |
| `queue_carrier_attempts` | Positive integer delivery attempts of the current queue message |
| `sync_request_attempts` | Nonnegative integer durable claims from `claimSync`; counts claims, not completed sends |
| `sync_snapshot_age_at_claim_seconds` | Whole seconds from the snapshot's `mirroredAt` to this delivery's claim clock; unavailable, invalid or future times are omitted |

Documented cause set: `discord_unavailable`, `in_progress`, `internal`, `rate_limited`, `unknown`, `upstream_timeout`.

| Cause (`sync_retry_code`) | Meaning |
| --- | --- |
| `in_progress` | The bot reports the operation is already in progress (409 with a retryable answer); another attempt for the same logical operation is underway |
| `rate_limited` | The bot or Discord rate-limited the call (429); a usable Retry-After above 0 sets the wait (fractions round up, values above 86400 cap at 86400), and an absent, zero or unusable value uses the attempt's backoff |
| `internal` | The bot reported a retryable internal error |
| `discord_unavailable` | The bot surfaced Discord-side unavailability |
| `upstream_timeout` | The bot's upstream call timed out |
| `unknown` | Any other, missing or malformed code. Transport errors (`BotTransportError`) never carry a code. Behavior is unchanged: the `retryable` flag still decides |

A new cause value added to `SyncRetryCode` must be documented in the tables
above and in the refusal list in `runbook-alerts.md`;
`test/sync-retry-cause-docs.test.ts` fails CI until both are.

No event payload, request body, bot response body, provider error message,
token, secret, key material, member/event identity or raw key is logged or
copied into this projection. Only own data properties are sampled; accessors
are never invoked. The Tail Worker does not forward these fields.

### Tally retry causes in Workers telemetry

```sh
# Live stream of classified retries (authorized Cloudflare access required).
# The queue consumer runs on two-web-jobs after the handoff: `sync retry
# classified` is emitted there (src/jobs/consumer.ts), not on two-web-next.
npx wrangler tail two-web-jobs --format json \
  | jq -c 'select(.logs[]?.message[]? | tostring | contains("sync retry classified"))'

# Count occurrences per cause over a saved tail file
jq -c '.logs[]? | select(any(.message[]?; . == "sync retry classified")) | .message[]? | select(type == "object")' \
  deliveries.json | grep -o '"sync_retry_code":"[a-z_]*"' | sort | uniq -c

# Same tally grouped by class
jq -c '.logs[]? | select(any(.message[]?; . == "sync retry classified")) | .message[]? | select(type == "object")' \
  deliveries.json | grep -o '"sync_retry_class":"[A-Za-z]*"' | sort | uniq -c
```

In the dashboard (**Workers & Pages → two-web-jobs → Observability**), filter
the message/text with `sync retry classified` over the incident window and
group by `sync_retry_code` (refusals) or `sync_retry_class`. These receipts
count occurrences, not distinct durable requests, and cannot reconstruct the
causes of earlier exhausted deliveries.

## Failure log lines

These `console.error` lines mean a request or job hit a failure path. Each row
gives the exact message, what it means, whether the request fails closed,
degrades or only logs, the first read-only check, and the fields the line
carries. Find a line with the message **contains** filter from
[Find a request](#find-a-request). Where a line carries an exception, it is the
class name only, never the raw error text, which can hold SQL bindings, tokens
or personal data. A line that carries a reason instead says so in its row.
Read-only checks only: a Workers Logs search, a `SELECT`, or a source file.

| Message | Meaning | Severity | First read-only check | Fields carried |
| --- | --- | --- | --- | --- |
| `Price alert Discord request failed` | Discord returned a 5xx or the request ended without a response. | Delivery stops for the current run. A send may already have reached Discord. | Search this message in the cron owner's Workers Logs and check the failing step and HTTP status. | `event`, `step`, `status`, `duration_ms`, release metadata |
| `Price alert run interrupted` | Price alert delivery hit a shared failure or an uncertain send. | The next scheduled run checks eligible alerts again. | Search this message in the cron owner's Workers Logs and compare its retry, unknown and failed counts with the Discord step logs. | `event`, run counts, release metadata |
| `Member read audit failed; refusing contents.` | The member-read audit write failed or reported no row written (`src/member-reads.ts`). | Fails closed: the contents are refused with the unavailable response. | Search logs for the line and the matching `http.request` status; then `SELECT count(*) FROM member_data_access_logs` over the same window to see whether writes resumed. | `exception` (class name), validated `request_id` |
| `admin guard could not resolve the session; refusing.` | The admin session lookup or pre-handler renewal threw (`src/admin/guard.ts`). | Fails closed with the database-unavailable response. | Search logs for the matching `http.request` status on `/admin` routes; then check database health with the [alert runbook](runbook-alerts.md). | `exception` (error name) |
| `admin guard could not revalidate the session; refusing.` | The post-handler admin-session liveness check threw (`src/admin/guard.ts`). | Fails closed with the database-unavailable response. | Search logs for the matching `http.request` status on `/admin` routes; then check database health with the [alert runbook](runbook-alerts.md). | `exception` (error name) |
| `event write-back enqueue failed; reconcile will re-dispatch` | Sending the event write-back to the sync queue threw (`src/events/sync.ts`). The request itself already succeeded. | Degrades: the write-back is late until reconcile re-dispatches it. | Search logs for the `eventKey` and `request_id`; then join through `events` (`event_sync_attempts` carries `event_id`, not `event_key`): `SELECT * FROM event_sync_attempts JOIN events ON events.id = event_sync_attempts.event_id WHERE events.event_key = '<eventKey>'` to see whether a later attempt landed. | `eventKey`, `exception` (error name), `request_id` |
| `agent-events failed` | The agent-events ingress threw before or while handling a request (`src/agent-events/route.ts`). | Fails closed: 503 `ingress_unavailable` for a database outage, otherwise 500 `internal_error`. | Search logs for the matching `http.request` status on the agent-events route; then `SELECT * FROM agent_event_audits` for the window. Shield 429 rows are a ~1% sample (multiply by ~100; every refusal warns `agent-events.shield.refused` or folds into its shed signal) and grantless 401s write no rows, so an audit count undercounts refusals. | `{ exception }` object (error class via `exceptionClass` in `src/alerts.ts`; non-Error throws log their type, never `undefined`) |
| `announcement reconciliation persistence failed` | The claim-backed announcement consumer could not complete a claim or outcome write. This path requires an injected store. | From delivery five onward, the consumer also emits `queue.failing` and continues requesting redelivery with backoff. Cloudflare Queues enforces the separate ten-retry limit. | Correlate the failure window with queue depth and unresolved reconciliation counts. Leave the original key fenced. | `exception` (class name only) |
| `announcement settlement enqueue failed` | After a claim-backed announcement returned classified evidence, both the outcome write and the settlement-carrier enqueue failed. This path requires an injected store and enqueue dependency. | The original carrier stays unacknowledged and retries. The observed diagnostics may be lost if neither write commits. | Check the queue and claim-store outage for the same time window. Leave the original claim fenced and check for an unresolved intent. | `exception` (class name only) |
| `sync retry result persistence failed` | A known sync-retry result could not be committed (`src/jobs/consumer.ts`), so the durable claim stays fenced. | Degrades: the delivery is retried after the known wait, or marked failed once tries run out. | Search logs for `sync retry classified` and `queue.failing` for the same event; see [sync-event retry-cause diagnostics](#sync-event-retry-cause-diagnostics). | Fixed reason string `sync retry result could not be persisted; request remains fenced` |
| `sync attempt settlement failed` | A definitive sync refusal could not be settled via `failSync` (`src/jobs/consumer.ts`), so the `event_sync_attempts` row stays `pending` and still blocks future revisions. | This delivery retries released-only. A redelivery carrying terminal intent re-runs settlement with backoff; past the carrier budget each unsettled redelivery raises the distinct `queue.failing` line (`terminal settlement unavailable; ...`), still without a `failed` stamp or ack, until the transport backstop drops the carrier and the pending row waits for operator recovery. A redelivery with no recorded intent waits on the nulled claim until the carrier exhausts with `job failed` / `queue.failing` reason `waiting carrier exhausted; request remains recoverable`; the refusal stays unrecorded and newer revisions stay blocked. | Search logs for the line (it carries no event key, only `exception`); then list null-fenced pending rows: `SELECT e.event_key, a.request_attempts, a.next_attempt_at FROM event_sync_attempts a JOIN events e ON e.id = a.event_id WHERE a.state = 'pending' AND a.next_attempt_at IS NULL`. See the operator-recovery paragraph in docs/runbook.md: no live reset or blind replay. | `exception` (class name) |
| `sync terminal intent failed` | The terminal-intent note (`terminal_reason`) for a definitive sync refusal could not be committed (`src/jobs/consumer.ts`); the claim reopens to a due deadline and settlement still runs on this delivery. | Degrades: a healed redelivery re-derives the verdict and re-notes; only a still-wedged store keeps the row unsettled on backoff retry. | Search logs for the line (it carries no event key, only `exception`); then list pending rows carrying intent: `SELECT e.event_key, a.request_attempts, a.terminal_reason FROM event_sync_attempts a JOIN events e ON e.id = a.event_id WHERE a.state = 'pending' AND a.terminal_reason IS NOT NULL`. | `exception` (class name) |
| `job threw` | A queue job threw something that is not a bot transport error, a terminal error or a refusal (`src/jobs/consumer.ts`). | Retries until the job runs out of tries, then it is buried and a `queue.failing` alert fires. | Search logs for `queue.failing` with the same job kind; then `SELECT * FROM queue_failed_jobs` for that kind. | Job `kind`, `exception` (class name) |
| `job failed` | A job returned a failed outcome (`src/jobs/consumer.ts`), and a `queue.failing` alert follows. | Terminal for that job; the ledger row is marked failed. | Search logs for `queue.failing` with the same job kind; then `SELECT * FROM queue_failed_jobs` for that kind. | Job `kind`, then the bounded failure reason (a stable code or class name, not raw error text) |
| `Member request failed; refusing contents.` | An unhandled error reached the shared error handler while a member read was active (`src/error-responses.tsx`). | Fails closed with a 503 "Member data is temporarily unavailable." body. | Search logs for the matching `http.request` record and its route. | `exception` (class name), validated `request_id` |
| `Profile request failed; refusing contents.` | A profile read or write reached the Hono error handler, or the Kit write adapter could not complete the request. | Fails closed: database-unavailable response for an outage, otherwise a 503 member text. | Search logs for the matching `http.request` record on a `/members` route. | `exception` (fixed built-in class on Kit), validated `request_id` |
| `profiles could not resolve the session; refusing.` | The Hono profile session lookup or renewal threw, or the Kit write adapter could not read the session. | Fails closed with the database-unavailable response. | Search logs for the matching `http.request` status; then `SELECT count(*) FROM web_sessions` to confirm the table is readable. | `exception` (fixed built-in class on Kit), validated `request_id` on Kit writes |
| `profiles could not revalidate the session; refusing.` | The post-handler profile-session liveness check threw (`src/profiles/routes-gate.ts`). | Fails closed with the database-unavailable response. | Search logs for the matching `http.request` status; then `SELECT count(*) FROM web_sessions` to confirm the table is readable. | `exception` (class name) |
| `draft ICS could not resolve the session; refusing.` | The draft ICS session rotation threw (`src/events/routes-feeds.ts`). | Fails closed with the database-unavailable response. | Search logs for the matching `http.request` status on the `.ics` route; then `SELECT count(*) FROM web_sessions` to confirm the table is readable. | `exception` (class name) |
| `events calendar could not resolve the session; refusing.` | The events calendar session rotation threw (`src/events/routes-calendar.tsx`). | Fails closed with the database-unavailable response. | Search logs for the matching `http.request` status on `/events`; then `SELECT count(*) FROM web_sessions` to confirm the table is readable. | `exception` (class name) |
| `profile save failed` | Hono or the Kit write adapter could not save a validated profile. | Responds with a definite or uncertain save failure for a database outage, otherwise a 500. | Search logs for the matching `http.request` status on the profile save route; then `SELECT updated_at FROM profiles` for that member. Malformed bodies warn separately. [Refused-write and invite-config warnings](#refused-write-and-invite-config-warnings) | `exception` (fixed built-in class on Kit), validated `request_id` |
| `queue preview audit failed; refusing preview.` | The post-handler queue-preview audit threw (`src/admin/queue-preview.ts`): missing preview/actor context or a rejected `activity_log` insert. The buffered 200 preview is replaced with the 503. | Fails closed with the `preview_unavailable` 503. | Search logs for the line and its `failureId`; then `SELECT count(*) FROM activity_log WHERE log_name = 'operations'` over the same window to see whether audit writes resumed, and check database health with the [alert runbook](runbook-alerts.md). | `exception` (class name), `failureId` (numeric queue failure id). Never the exception message, SQL text, bindings, request URI, or any payload |
| `queue preview source read failed; refusing preview.` | The queue-preview source read threw (`src/admin/queue-preview.ts` via `previewFailedJob`). | Fails closed with the `preview_unavailable` 503. | Search logs for the line and its `failureId`; then `SELECT id, kind FROM queue_failed_jobs WHERE id = <failureId>` to confirm the row is readable, and check database health with the [alert runbook](runbook-alerts.md). | `exception` (class name), `failureId` (numeric queue failure id). Never the exception message, SQL text, bindings, request URI, or any payload |
| `source evidence snapshot failed; refusing evidence.` | The guarded source-evidence snapshot threw (`src/admin/source-evidence.ts`): a source read, freshness check or statement-shape validation failed. Ends the single attempt. | Fails closed with the `evidence_unavailable` 503. | Search logs for the line and its `incidentId`; then `SELECT id FROM queue_failed_jobs WHERE id = <incidentId>` to confirm the failed-row read, and check database health with the [alert runbook](runbook-alerts.md). | `exception` (class name), `incidentId` (numeric incident id). Never the exception message, SQL text, bindings, request URI, or any payload |
| `source evidence database missing; refusing evidence.` | No database is configured (`src/admin/source-evidence.ts`): neither `DATABASE_URL` nor the `DB` Hyperdrive binding resolved, so the snapshot never started. | Fails closed with the `evidence_unavailable` 503. | Search logs for the line and its `incidentId`; then confirm the deployment carries a database binding (miniflare/Hyperdrive config for staging) before suspecting the database itself. | `exception` (fixed `MissingConfiguration`: nothing threw), `incidentId` (numeric incident id). Never the env, a URI, or any payload |
| `queue redispatch prerequisites missing; refusing redispatch.` | No producer prerequisites on the real dispatch path (`src/admin/queue-redispatch.ts`): `SYNC_EVENT_QUEUE` unbound or no database URL resolved, so dispatch never started and nothing was written. | Fails closed with the `redispatch_unavailable` 503. | Search logs for the line and its `failureId`; then confirm the deployment carries a queue binding and a database binding (miniflare/Hyperdrive config for staging) before suspecting the database itself. | `exception` (fixed `MissingConfiguration`: nothing threw), `failureId` (numeric queue failure id). Never the env, a URI, or any payload |
| `logout revocation failed` | Revoking the presented session (or its auth-status lineage) threw (`src/auth/sign-out.ts`). | Fails closed with the 503 "Sign-out temporarily unavailable" body (the branded maintenance page for HTML callers); the browser cookies are not cleared. | Search logs for the line and join by `request_id` to the matching `http.request` 503 on `POST /logout`; then `SELECT count(*) FROM web_sessions` to confirm the table is readable. See [Login-start store failures and logout revocation](#login-start-store-failures-and-logout-revocation) for the sibling login-start warns. | `exception` (class name), validated `request_id` |
| `logout everywhere revocation failed` | Resolving the acting member or sweeping their live sessions threw on `POST /logout/everywhere` (`src/auth/sign-out.ts`). | Fails closed with the same 503 "Sign-out temporarily unavailable" body as single logout; the browser cookies are not cleared and the sweep is atomic, so a retry re-resolves and re-sweeps. | Search logs for the line and join by `request_id` to the matching `http.request` 503 on `POST /logout/everywhere`; then `SELECT count(*) FROM web_sessions` to confirm the table is readable. | `exception` (class name), validated `request_id` |

### Kit admin read code-bug alerts

Seven `error.alert` diagnostics, one per Kit admin read leg. Each fires when a
non-outage error (a code bug) escapes that leg's read, before the error
rethrows — mirroring the activity-log sibling (`reportLoadFailure` in
`src/admin/kit-activity-log.ts`). A classified `isDatabaseUnavailable` failure
stays silent on every leg (the resolver legs resolve `{ kind: "unavailable" }`,
the two list loads map it to `error(503)`), and a null database answers
`unavailable` with zero alert lines, so these rows never fire for a
downstream outage. Rollout: only the join-attempts pair is Kit-served today
(`enabled: true`); the featured, events-list and event-edit legs fire once
their manifest entries flip (`src/route-ownership.ts`).

| Message | Meaning | Severity | First read-only check | Fields carried |
| --- | --- | --- | --- | --- |
| `error.alert` with `route` `/admin/featured` | A non-outage error escaped the Kit featured-list read (`resolveKitFeaturedList` in `src/admin/kit-featured.ts`). | Fails closed: SvelteKit renders the branded 500 error shell (static copy; the failure is never echoed), which the hook's member-read boundary releases only after its audit decision — `memberReadResponse` in `src/member-reads.ts` refuses only when `resolve()` itself rejects or the audit write fails. | Search logs message-contains `"error.alert"` with `"route":"/admin/featured"` over the window; the `"fingerprint":"<Class>@/admin/featured"` value groups repeats (muted per isolate for 5 minutes). These lines carry no `request_id` — the resolvers have no request context — so join to `http.request` by time window, and triage the exception class as a code bug, not database health (an outage would have stayed silent). | `fingerprint` (`<Class>@/admin/featured`), `exception`/`error_class` (class only), `method: GET`, `route`, `build_sha`/`release`; no `request_id`, subject, cookie or row content |
| `error.alert` with `route` `/admin/featured/:id` | A non-outage error escaped the Kit featured-edit read (`resolveKitFeaturedEdit` in `src/admin/kit-featured-edit.ts`). | Fails closed: same branded-500 release as the featured-list row. | Same search with `"route":"/admin/featured/:id"`; same time-window join and code-bug triage. | `fingerprint` (`<Class>@/admin/featured/:id`), `exception`/`error_class` (class only), `method: GET`, `route`, `build_sha`/`release`; no `request_id`, subject, cookie or row content |
| `error.alert` with `route` `/admin/events` | A non-outage error escaped the Kit events-list read (`listEvents` in `web/src/routes/admin/events/+page.server.ts`). | Fails closed: same branded-500 release as the featured-list row. | Same search with `"route":"/admin/events"`; same time-window join and code-bug triage. | `fingerprint` (`<Class>@/admin/events`), `exception`/`error_class` (class only), `method: GET`, `route`, `build_sha`/`release`; no `request_id`, subject, cookie or row content |
| `error.alert` with `route` `/admin/events/:key` (event `get` leg) | A non-outage error escaped the Kit event-edit event read (`resolveKitEventEdit` in `src/admin/kit-event-edit.ts`). | Fails closed: same branded-500 release as the featured-list row. | Same search with `"route":"/admin/events/:key"`; the get and roster legs share one fingerprint, so the 5-minute mute dedupes repeats across both legs. Same time-window join and code-bug triage. | `fingerprint` (`<Class>@/admin/events/:key`), `exception`/`error_class` (class only), `method: GET`, `route`, `build_sha`/`release`; no `request_id`, subject, cookie or row content |
| `error.alert` with `route` `/admin/events/:key` (roster `list` leg) | A non-outage error escaped the Kit event-edit roster read, after the event row itself loaded (`resolveKitEventEdit` in `src/admin/kit-event-edit.ts`). | Fails closed: same branded-500 release as the featured-list row. | Same search with `"route":"/admin/events/:key"`; shares its fingerprint with the get leg above, so one mute covers both. Same time-window join and code-bug triage. | `fingerprint` (`<Class>@/admin/events/:key`), `exception`/`error_class` (class only), `method: GET`, `route`, `build_sha`/`release`; no `request_id`, subject, cookie or row content |
| `error.alert` with `route` `/admin/join-attempts` | A non-outage error escaped the Kit join-attempts list read (`listJoinAttempts` in `web/src/routes/admin/join-attempts/+page.server.ts`). | Fails closed: same branded-500 release as the featured-list row. | Same search with `"route":"/admin/join-attempts"`; same time-window join and code-bug triage. | `fingerprint` (`<Class>@/admin/join-attempts`), `exception`/`error_class` (class only), `method: GET`, `route`, `build_sha`/`release`; no `request_id`, subject, cookie or row content |
| `error.alert` with `route` `/admin/join-attempts/:id` | A non-outage error escaped the Kit join-attempt detail read (`resolveKitJoinAttemptDetail` in `src/admin/kit-join-attempt-detail.ts`). | Fails closed: same branded-500 release as the featured-list row. | Same search with `"route":"/admin/join-attempts/:id"`; same time-window join and code-bug triage. | `fingerprint` (`<Class>@/admin/join-attempts/:id`), `exception`/`error_class` (class only), `method: GET`, `route`, `build_sha`/`release`; no `request_id`, subject, cookie or row content |

Each diagnostic line stands alone. The hook's member-read boundary alerts only
when `resolve()` itself rejects or the audit write fails
(`memberReadResponse` in `src/member-reads.ts`); a load rejection is
converted to the branded 500 shell inside `resolve()`, so no second line
follows for the same rethrow absent a simultaneous audit failure, which
carries its own fingerprint.

Agent-runnable fire/silent proof per leg (fixtures only, no `DATABASE_URL`):

```sh
npx vitest run test/kit-admin-read-code-bug-alerts-acceptance.test.ts test/kit-admin-list-code-bug-alerts.test.ts
```

Expected: 13 passed on the acceptance file — each resolver leg's `TypeError`
emits exactly one `error.alert` and rethrows the same error, while transport
(`ECONNREFUSED`) and server-unavailable (`PostgresError` `57P03`) failures
resolve `{ kind: "unavailable" }` with no new alert line — plus 7 passed on
the list-leg pins. The list loads own their read in the server binding, so
the pins assert their source call shape; the identical call shape's
fire/silent behavior is covered by the acceptance file above.

### Queue ledger, lock and malformed-carrier warnings

These `console.warn` lines come from the queue consumer
(`src/jobs/consumer.ts`). None pages: ledger and lock cleanup are
best-effort and bounded so they never hold the batch open, and a malformed
carrier is discarded without trusting any of its fields. Each row gives the
exact message, what it means, why it does not page, and the first read-only
check. Find a line with the message **contains** filter from
[Find a request](#find-a-request). Read-only checks only: a Workers Logs
search, a `GET /up` read, or a `SELECT`. Never replay a message, insert or
delete a ledger row, clear a lock, or reset a sync claim to investigate.

| Message | Meaning | Severity | First read-only check | Fields carried |
| --- | --- | --- | --- | --- |
| `queue malformed message discarded` | The carrier matched neither envelope shape, so `toQueueMessage` returned null (`src/jobs/envelope.ts:62-79`, dropped at `src/jobs/consumer.ts:156-160`): an unknown `kind`, a wrong-type or missing required key (non-string `jobId`, non-UUID `leaseToken`, a string `role-assign` key, a non-string announcement body; `src/jobs/envelope.ts:10-46`), or a W8 write-back with the wrong `action`, a missing `eventKey`/`idempotencyKey`, or `dedupeKey` not equal to `eventKey`. Ack-and-drop for this message only; the rest of the batch still runs. Member impact for a sync-event or W8 carrier: one sync write-back lost for that carrier only; a dirty revision stays dirty until reconcile re-dispatches it on its schedule. An announcement or `role-assign` discard (both run on `two-internal-action`, `src/jobs/consumer.ts:41-52`) has no reconcile backstop: that payload is lost permanently (reconcile redispatches sync events only, `src/jobs/cron.ts:78,107`). | No page. This path never fires `queue.failing` and never touches the ledger or lock. Escalation boundary: for a sync-event carrier, a lone discard with a flat stale count is a poison carrier, nothing to fix; a burst or a growing stale count after a deploy points at a producer bug, route to the owning team with the window and counts. Internal-action discards leave the stale count flat by construction, so a flat count alone does not clear those kinds. | Filter Workers Logs message/text with the exact line on the consumer Worker over the incident window (staging `two-web-jobs`; production `two-web-jobs-production` after the jobs transfer, `two-web-next-production` before it) and tally sightings; confirm no `queue.failing` follows in the window. Then trend the `staleEventKeys` count across reconcile passes (`*/10 * * * *`), mirroring the clock-free stale predicate (`src/jobs/events.ts:131-184`; tries = 6, `src/jobs/constants.ts:1-6`). The scheduled pass also drops not-yet-due retries before LIMIT using the scheduler clock, so this count includes sleeping retries the current pass will not dispatch: `SELECT count(*) FROM events e WHERE EXISTS (SELECT 1 FROM event_sync_attempts p WHERE p.event_id = e.id AND p.state = 'pending' AND p.request_attempts > 0 AND p.request_attempts < 6 AND p.next_attempt_at IS NOT NULL) OR (e.status IN ('published', 'cancelled') AND NOT EXISTS (SELECT 1 FROM event_sync_attempts r WHERE r.event_id = e.id AND r.revision = e.sync_revision AND r.state = 'failed') AND NOT EXISTS (SELECT 1 FROM event_sync_attempts b WHERE b.event_id = e.id AND b.state = 'pending' AND (b.request_attempts >= 6 OR b.next_attempt_at IS NULL)) AND (e.sync_revision > e.synced_revision OR (e.status = 'published' AND (e.discord_event_id IS NULL OR EXISTS (SELECT 1 FROM rsvps s WHERE s.event_id = e.id AND s.synced_to_discord_at IS NULL)))))`. A count that drains on later passes recovered; a count that grows points at the producer. There is nothing to replay: the payload was never recorded. Never replay a message to investigate. | None (message only): no `requestId`, event key, `kind`, queue, or exception, so correlate by time window plus revision state, not by a request key; the line cannot tell a sync-event discard from an internal-action one |
| `queue ledger <op> failed` | A best-effort ledger transition failed or hit the 2 s bound (`src/jobs/consumer.ts:167`). `<op>` is one of `reserved`, `released`, `dequeued`, `failed`. Job processing continues; the terminal ack or retry still lands. | No page. A stale ledger row is a visible backlog, not a silent loss. | Read `GET /up` (`queue.status`, `pending`, `oldest_ready_wait_age_seconds`, `ready_wait_severity`; `pending >= 20` is `degraded`) per [Read `/up` without mistaking liveness for readiness](runbook.md#read-up-without-mistaking-liveness-for-readiness); then `SELECT job_id, kind, key, available_at, reserved_at, created_at FROM queue_jobs ORDER BY created_at, job_id LIMIT 100`. Never insert or delete a ledger row to investigate. | `exception` (class name only, never the message, which can carry SQL bindings or secrets) |
| `queue lock release timed out` | The lock `release` hung past the 2 s bound (`src/jobs/consumer.ts:183`). The terminal ack still lands and the rest of the batch still runs. | No page. A stuck lock row self-heals via its TTL (`job_unique_locks.expires_at`; reads treat expired rows as gone). | Search logs for the line; then `SELECT key, expires_at, expires_at > clock_timestamp() AS still_live FROM job_unique_locks ORDER BY expires_at, key LIMIT 100`: `still_live = false` already self-healed. Never delete rows by age or clear locks as a workaround ([Queue containment](runbook.md#queue-containment-drain-and-failed-job-replay)). | `{ scope }` object (the sanitized unique lock key, single-line and bounded; a hostile event key cannot split the log line) |
| `queue lock release failed` | The lock `release` rejected (`src/jobs/consumer.ts:189`). Same handling as the timeout: the ack lands, the batch continues, the TTL heals. | No page: TTL self-heal, same as the timeout row. | Same lock-table `SELECT` as the timeout row; a live row expires on its own. Same never-delete rule. | Single `{ scope, exception }` object (sanitized unique lock key plus the class name only) |
| `sync successor dispatch timed out; reconcile will retry` | The post-ack successor check and dispatch hit the 2 s bound and aborted (`src/jobs/consumer.ts:459`). The lock was already released; a rejected or timed-out send still leaves the dirty revision for reconciliation. | No page. Reconcile re-dispatches stale revisions every 10 minutes (`*/10 * * * *`). | Search logs for the line; then check whether a later sync landed: `SELECT sync_revision, synced_revision, discord_event_id FROM events WHERE event_key = '<eventKey>'` (`synced_revision` catching up to `sync_revision` means reconcile recovered it). Never replay a sync to investigate. | None (message only) |
| `sync successor dispatch failed; reconcile will retry` | The successor dispatch threw and was caught (`src/jobs/consumer.ts:469`). Same backstop as the timeout: the dirty revision stays for reconcile. | No page: same 10-minute reconcile backstop. | Same revision `SELECT` as the timeout row. Never replay a sync to investigate. | `exception` (class name only, never the message, which can carry SQL or connection secrets) |
| `sync terminal claim reopen timed out` | The best-effort claim reopen to a due deadline after a failed terminal-intent note hit the 2 s bound (`reopenTerminalClaim` in `src/jobs/consumer.ts:236-260`, warn at `:240`, `LEDGER_TIMEOUT_MS = 2000` at `:26`): without a due deadline a healed redelivery would wait on the nulled claim, so a healed redelivery re-runs the bot flow, re-derives the verdict and re-notes instead. | No page. Warn only; settlement still runs on this delivery (the settlement race at `:204` runs unchanged after the reopen). | Filter the jobs-Worker logs (**Workers & Pages → two-web-jobs → Observability**) for the line; then list pending rows by `next_attempt_at` null-vs-due: `SELECT e.event_key, a.request_attempts, a.next_attempt_at FROM event_sync_attempts a JOIN events e ON e.id = a.event_id WHERE a.state = 'pending' ORDER BY a.next_attempt_at NULLS FIRST LIMIT 100` (`NULL` = still on the nulled claim; due = reopened and eligible for redelivery). Never reset a sync claim to investigate. | `{ scope }` object (the sanitized unique key for the event being reopened, single-line and bounded; the same value the lock lines log for this event) |
| `sync terminal claim reopen failed` | The same best-effort reopen rejected (`src/jobs/consumer.ts:253`): the pending lookup or the defer-to-due write threw. Same handling as the timeout: the settlement race still runs this delivery. | No page: same as the timeout row. | Same pending-row `SELECT` as the timeout row. Same never-reset rule. | `exception` (class name only, never the message, which can carry SQL or connection secrets) |

### Shield refusal and pre-auth refusal warns

This section triages the refusal and pre-auth `console.warn` codes. Final
429s emit the shield refusal codes; a sampled audit timeout instead returns
503 and emits neither code. The audit sample rate is unchanged.

| Message | Meaning | Severity | First read-only check | Fields carried |
| --- | --- | --- | --- | --- |
| `agent-events.shield.refused` | An over-budget outer-shield 429 refusal took a log token (`src/agent-events/shield.ts`). Every refusal takes a token from the isolate's in-memory bucket (burst 20, one refill per 3 s); overflow folds into `agent-events.shield.refused.shed` instead of warning per refusal. The audit row still fires on its own ~1% sample (`SHIELD_REFUSAL_AUDIT_RATE = 0.01`): to estimate true refusals, multiply sampled `shield:credential` / `shield:anonymous` audit rows by ~100; use refused warns plus shed `dropped` counts only as a process-local lower-bound signal over the isolate's lifetime, not an exact per-window total. Pending drops wait for a later tokenless refusal (no idle flush), disappear on restart, and can be reported in a later window. | Warn only: no page. A 429 here is the shield doing its job, not an outage. | Filter logs message/text with `agent-events.shield.refused` over the window and split by `bucket_class`; add the `agent-events.shield.refused.shed` `dropped` counts for the same isolates; then `SELECT operation, payload_digest, count(*) FROM agent_event_audits WHERE created_at > now() - interval '1 hour' AND operation LIKE 'shield:%' GROUP BY operation, payload_digest`. One `shield:credential` digest recurring with steadily climbing refused volume within a single isolate's warns points at a misconfigured client looping over budget (route to the credential owner to slow its loop); many distinct credential digests point at spray. `shield:anonymous` rows always store a null digest by design, so grouping yields a single row that cannot attribute source: read anonymous spray vs single client from `bucket_class` volume and `http.request` 429s only. Correlate with `http.request` 429 volume on `POST /api/agent-events`. | `bucket_class` (`credential` or `anonymous`), `outcome` (`rate_limited`). Never raw identity. |
| `agent-events.shield.refused.shed` | The shield's refusal-log bucket was spent, so refusals folded into the bounded shed signal instead of warning per refusal: at most one warn per 3 s refill window per isolate. The `dropped` count is the refusals dropped since the previous shed emit. Pending drops flush only on a later tokenless refusal, not on idle or token-bearing refusals, and disappear on restart; the sum is a lower bound over the isolate's lifetime, not an exact per-window total. | Warn only: no page. Shed volume is the signal, not an outage. | Sum `dropped` across `agent-events.shield.refused.shed` warns for the window and add the `agent-events.shield.refused` warns for the same isolates; a climbing shed sum with flat refused warns is a sustained flood over the log budget. Correlate with `http.request` 429 volume on `POST /api/agent-events`. | `dropped` (count only). Never identity, bucket, or body. |
| `agent-events.ingress.pre_auth_refusal` | A pre-auth refusal was sampled (`src/agent-events/ingress.ts:41`): an overlong bearer (> 512 chars), a missing/unknown grant 401, or a grantless control-byte 422. The warn fires on a ~1% sample (`PRE_AUTH_REFUSAL_WARN_RATE = 0.01`): multiply warns by ~100 to estimate true refusals. Grantless refusals write zero audit rows by contract, so an audit count undercounts them to zero. | Warn only: no page. A 401/422 here is the ingress refusing before auth, not an outage. | Filter logs message/text with `agent-events.ingress.pre_auth_refusal` over the window; then compare against `http.request` 401/422 volume on `POST /api/agent-events` for the same window and confirm `SELECT count(*) FROM agent_event_audits WHERE request_id = '<request_id from the sampled warn>'` shows zero rows (zero is expected for these refusals, not a gap). A steady low-rate warn stream with matching 401s and zero matching audit rows points at a misconfigured client (unknown or rotated credential, overlong bearer; route to the provisioning owner, never replay or log the bearer); a burst of warns with a 401/422 spike points at spray. Overlong bearers are never demoted to the anonymous shield bucket, so a rotation flood mints no shield rows. | Server-minted `request_id` only. Never credential, body, operation, key, or anything else the caller chose. |

What the bucketing and sampling deliberately hide, and why: shield refused
warns have a 20-token burst per isolate, then recover one token per 3 s, with
shed counts replacing tokenless per-hit lines; 99 of 100 shield refusals still write no audit row,
and pre-auth refusals leave no warn and no audit row at all, so exact
per-hit granularity is gone by design. The shield warn carries only the
bucket class + outcome (the shed warn only the drop count); the pre-auth
warn carries nothing but the server-minted `request_id`; the sampled audit
row carries only the bucket class with a credential sha256 (or null for
anonymous), never the raw bearer, body, operation, key, event key, or IP
bytes. Refusals are attacker-proportional volume, so exact logging would let
a flood dictate log and table growth. The token bucket bounds log volume
while the shed signal keeps a storm visible: a flood of distinct buckets
spends the shared allowance into shed, never into silence. Lock-contention
503s keep their exact error audit because a contention burst is a retryable
load signal, not attacker volume.

### `/up` degrade warnings

These five `console.warn` lines come from the shared `/up` handler
(`src/up-response.ts`, `src/up-queue.ts`, `src/up-database.ts` and
`src/up-config.ts`). None pages on its own: the queue-only `unknown` still
answers HTTP 200, and each 503 feeds the existing
[`uptime.down`](runbook-alerts.md#scheduled-up-prober-uptimedown) prober
rather than a new page. Each row gives the exact message, what it means, why
it does not page, and the first read-only check, including what the degraded
`/up` body still proves. Find a line with the message **contains** filter
from [Find a request](#find-a-request). Read-only checks only: a Workers
Logs search, a `GET /up` read, a `SELECT`, or a source or deployed-config
read. Never set a secret, run or repair migrations, replay a sync, or
substitute another backend or credential to investigate.

| Message | Meaning | Severity | First read-only check | Fields carried |
| --- | --- | --- | --- | --- |
| `Health check could not build the database client.` | The `postgres()` client constructor threw synchronously (`src/up-response.ts:30`), so neither the DB/schema read nor the queue-ledger read started. | No page. The 503 feeds the existing `uptime.down` prober (red for over two minutes); the warn adds no new paging. | Read `GET /up` per [Read `/up` without mistaking liveness for readiness](runbook.md#read-up-without-mistaking-liveness-for-readiness): expect HTTP 503 with `db: error`, `pending_migrations: null` and `queue.status: unknown` with `detail: "queue ledger is not configured."` That triple proves the route served but neither store was read; the `config` and `revision` slices stay valid. Route the unreachable or malformed selection (`DATABASE_URL`, else `DB.connectionString`) to the Operator. Never substitute another backend or credential. | `exception` (class name only) |
| `Health check could not read the queue depth; reporting unknown.` | The ledger measure threw or hit the response deadline (`src/up-queue.ts:84`); the failure is reported as `unknown`, never thrown to the route. | No page. Queue-only `unknown` still answers HTTP 200 when DB/schema is ready, so the prober does not fire; backlog visibility is reduced, not lost, and ledger rows are unchanged. | Read `GET /up`: `queue.status: unknown` with all seven measurements `null`, `ready_wait_severity: unknown` and `detail: null` still proves `db: ok` with `pending_migrations: 0` and the `config` slice when present; then `SELECT job_id, kind, key, available_at, reserved_at, created_at FROM queue_jobs ORDER BY created_at, job_id LIMIT 100`. Never insert or delete a ledger row to investigate. | `exception` (class name only, never the message: the queue tables carry job payloads and the endpoint must not leak one into a log) |
| `Health check could not establish database/schema readiness.` | The DB ping or the migration-ledger read threw or hit its deadline (`src/up-database.ts:106`). `db` reads `ok` when the ping passed but the ledger failed, else `error`; `pending_migrations` is `null` either way. | No page on the line itself. The 503 feeds the existing `uptime.down` prober. | Read `GET /up`: `db` plus `pending_migrations: null` with a still-measured `queue.status` proves the queue slice survived and only the DB/schema half failed; then check database health with the [alert runbook](runbook-alerts.md). Never run or repair migrations through `/up`. | `exception` (class name only) |
| `Health check found SESSION_SECRET too weak: it must be at least 32 characters with no leading or trailing whitespace.` | `SESSION_SECRET` is configured but fails the documented strength floor (`src/up-config.ts:44`): under 32 characters or with leading or trailing whitespace. A weak session key takes precedence over a missing Discord secret, so fixing it can surface `config: "missing"` next. | No page on the line itself. The 503 with `config: "weak"` feeds the existing prober. | Read `GET /up`: `config: "weak"` with measured `db` and `queue` slices proves the stores are healthy and only the secret fails; then read the floor in [`SESSION_SECRET` strength and rotation](config.md#session_secret-strength-and-rotation). Route the fix to the Operator (`wrangler secret put` on the target); never weaken the probe. | `secret: "SESSION_SECRET"` plus the requirement text, never the value |
| `Health check found required Worker secrets missing.` | One or more required secrets is absent, empty or whitespace-only (`src/up-config.ts:52`). The body answers 503 with `config: "missing"` and never names which secret. | No page on the line itself. The 503 feeds the existing prober. | Read `GET /up`: `config: "missing"` with measured `db` and `queue` slices proves the stores are healthy; only these names are safe to list from the log line, never values: `SESSION_SECRET`, `DISCORD_CLIENT_SECRET`, `DISCORD_BOT_TOKEN`. Route the fix to the Operator under [Deploy and record the rollback pointer](runbook.md#deploy-and-record-the-rollback-pointer); never echo a value. | `missing` (secret names only, never values) |

### Steam store refresh

Filter the live production cron owner's Workers Logs for `event = steam_store_refresh`.
Each enabled ten-minute run emits one record. `status` is `no_due_work` for an
empty selection, `budget_denied` for an exhausted reservation, `rate_limited`
for a shared block or Steam 429, `time_limit` if the batch ran out of time,
`failed` for an unexpected job error, or `completed` if all selected apps
were processed. Read `status` together with the counts to distinguish a
completed refresh with writes from one where every lease was lost or retried.

`due` is the number of selected apps, capped at 30. `written` counts confirmed
cache updates, including a cached absence. `lost_claim` counts refused claims
and lease-fenced updates that matched no row. `retryable_failure` counts rows
rescheduled with the existing retry delay. `rate_limited` counts apps halted
mid-refresh and is zero if a shared block prevents reservation. `duration_ms`
covers the run including database setup and cleanup. The record carries no app
IDs, error messages, or Steam payloads.

### Sync-settlement and reconcile warnings

The warnings below cover EventStore operations, the sync successor-settlement
path and scheduled reconcile/prune passes (`src/jobs/events.ts`,
`src/jobs/worker.ts`, `src/jobs/ledger.ts`, `src/jobs/cron.ts`). None pages by
itself: pager signals come from the existing `queue.failing` or
`scheduled.failing` paths in the
[alert runbook](runbook-alerts.md#source-lines), never from these lines.
Read-only checks only: a Workers Logs search on the jobs Worker
(`two-web-jobs`), a `SELECT`, or a source file. Never re-dispatch,
replay a sync, or reset a claim to investigate. The post-ack successor
dispatch pair (`sync successor dispatch timed out; reconcile will retry` and
`sync successor dispatch failed; reconcile will retry`,
`src/jobs/consumer.ts:554,566`) is triaged under
[Queue ledger, lock and malformed-carrier warnings](#queue-ledger-lock-and-malformed-carrier-warnings):
reconcile owns recovery for both; never manually re-dispatch or replay.

| Message | Meaning | Severity | First read-only check | Fields carried |
| --- | --- | --- | --- | --- |
| `sync successor settlement lifetime expired; unsettled ledger rows remain tracked` | The `waitUntil` successor-settlement extension (`successorLifetime` in `src/jobs/worker.ts:80`) hit its 30 s bound before the after-ACK successor work (dispatch plus exact-`jobId` ledger compensation on fresh pools) settled. Late work may still complete; a row is never deleted merely for being unsettled. | Warn only; no pager. | Filter the jobs Worker logs for the line over the window (it carries no `jobId`); then `SELECT job_id, kind FROM queue_jobs` to confirm tracked rows versus drained. | None (message only) |
| `sync store operation failed` | A bounded `prepareSync`, `claimSync`, `completeSync`, `deferSync` or `pendingSync` operation rejected (`src/jobs/events.ts`). Both database lock and statement waits are capped at 2 seconds, transaction-locally. The error still propagates to the caller; the warning alone does not prove a timeout or a retry. | Warn only; no page from this line. Existing queue/reconcile disposition and exhaustion rules still apply. | Filter jobs Worker logs for this line and the adjacent class-only job/reconcile diagnostic; read `GET /up` for live queue depth. Never reset a claim, replay a sync or substitute a credential to investigate. | `exception` (bounded class name only; never SQL, parameters, connection details or the driver message) |
| `queue ledger compensation failed` | The `trackingQueue` send path (`src/jobs/ledger.ts:47`) threw (the ledger `enqueued` write failed, the send was rejected or cancelled, or the signal aborted) and the exact-`jobId` compensation (`dequeued`) also threw. The original error still propagates to the dispatcher; a committed row hidden behind a lost INSERT response stays visible as backlog, and a later reconciliation cannot remove it. | Warn only; no pager. | Filter logs for the line and its `job_id` field; then `SELECT * FROM queue_jobs WHERE job_id = '<jobId>'` to see whether the phantom row remains. | Single `{ job_id, exception }` object: `job_id` (the canonical UUIDv4 minted for the ledger row) plus `exception` (bounded class via `queueExceptionClass`: `constructor.name` for Errors, `typeof` for non-Errors) |
| `Event reconcile key failed.` | One stale key's `pendingSync`/dispatch threw inside `reconcileEvents` (`src/jobs/cron.ts:119`); it counts as `failed` without starving the rest of the pass, and the first error is kept for the total-outage rethrow (a multi-key pass with only failures rethrows). | Warn only per key; no page from this line. A resolved partial pass pages once after the flight commits via `ReconcilePartialFailureError`, and an all-failed multi-key pass rethrows its real class: see [`scheduled.failing`](runbook-alerts.md#source-lines). | Filter the jobs Worker logs for the line and its `key`. If the pass emits `Event reconcile pass completed.`, read its counts (`failed` above 0 with `resynced`/`absorbed` preserved). Otherwise, inspect the corresponding `scheduled.failing` entry and rethrow class. | `key` (the stale event key being redispatched), `error_class` (exception class via `exceptionClass`; driver messages, which can echo bound values, are never logged) |
| `Model prune pass hit per-table batch cap with rows possibly pending.` | The `job_unique_locks` expiry sweep (`src/jobs/cron.ts:370`) hit the per-pass batch ceiling with a full final batch, so rows may still be pending. This warn fires only for the lock table; other-table caps stay warn-free per the paging contract. The pass still returns its counts and never throws on a cap hit. | Warn only; no page from this line. A cap-only pass pages once after the flight commits via `PruneBatchCapError`; a co-occurring table failure pages with its own class instead: see [`scheduled.failing`](runbook-alerts.md#source-lines). | Check the next prune pass's warn and carried counts. A capped pass does not emit `Model prune pass completed.`; if that line appears, the pass was uncapped and deleted rows. Consecutive warnings mean the lock-table sweep remains capped; they do not distinguish a pre-existing backlog from new inflow. The carried counts are rows deleted during that pass, not the remaining backlog. | Eight per-table totals (`agentEventAudits`, `accessLog`, `joinAttempts`, `idempotencyKeys`, `searchLog`, `boardViews`, `sessions`, `jobUniqueLocks`) plus `cappedTables` |

None of these fields is PII-adjacent: `key` is the sync event key being
redispatched (never a member identity), `job_id` is a random UUIDv4 minted
for the ledger row, and `exception`/`error_class` are bounded class names,
never messages, SQL text, tokens, Discord IDs or payload bodies.

### Queue redispatch warnings

Three `console.warn` lines mark failed operator redispatch attempts on the
admin route (`src/admin/queue-redispatch.ts`, served by the web Worker, not
the jobs Worker). Each covers one throw leg: the audit-receipt write, the
candidate load, or the dispatch itself. The response keeps its existing
envelope in every leg (503 `redispatch_unavailable`); the warning is the
only new observable. None pages: a lone sighting is one failed attempt the
operator can retry (a retry writes its own receipt); a burst points at the
audit database, the source database, or the queue binding respectively.
Read-only checks only: a Workers Logs search on the web Worker, a `SELECT`,
or a source file. Never re-dispatch, replay a sync, or reset a claim to
investigate.

| Message | Meaning | Severity | First read-only check | Fields carried |
| --- | --- | --- | --- | --- |
| `Queue redispatch audit failed; refusing the dispatch.` | The `activity_log` receipt write threw in `recordAttemptOrRefuse` (`src/admin/queue-redispatch.ts`), so the dispatch was refused before anything was queued: no dispatch ever answers without a trail. | Fails closed with 503 `redispatch_unavailable`; does not page. | Filter web Worker logs for the line and its `failure_id`; then `SELECT count(*) FROM activity_log WHERE log_name = 'operations'` over the window to see whether receipts resumed, and check database health with the [alert runbook](runbook-alerts.md). | `exception` (class name via `queueExceptionClass`, never the message, SQL bindings or diagnostics), `failure_id` |
| `Queue redispatch candidate load failed.` | Loading the failed-job replay candidate threw (`queueRedispatchHandler` in `src/admin/queue-redispatch.ts`); no receipt was written and nothing was queued. | Fails closed with 503 `redispatch_unavailable`; does not page. | Filter web Worker logs for the line and its `failure_id`; then `SELECT * FROM queue_failed_jobs WHERE id = <failure_id>` to confirm the row still exists for a retry. | `exception` (class name via `queueExceptionClass`), `failure_id` (the parsed request id) |
| `Queue redispatch dispatch failed.` | The dispatch itself threw after the attempt receipt was written (`queueRedispatchHandler` in `src/admin/queue-redispatch.ts`); the 503 keeps the attempt receipt and ledger compensation removes the un-sent row. | Fails closed with 503 `redispatch_unavailable`; does not page. | Filter web Worker logs for the line and its `failure_id`; then read the live queue rows (not the audit trail) to confirm nothing was queued, and compare the deployed queue producer bindings with the environment's wrangler config. | `exception` (class name via `queueExceptionClass`), `failure_id` (from the candidate preview) |

Silent by design around these lines: success, the keep-refusal 409 and
the unknown-id 404 emit nothing — those paths throw nothing, so there is no
failure to classify. The prerequisite refusal (no `SYNC_EVENT_QUEUE`
binding or database with no dispatch seam) stays silent on `console.warn`
but emits the `queue redispatch prerequisites missing` error row above,
which pins that leg.

### Moderator-recompute, trust-host and session-fallback warnings

Five `console.warn` diagnostics stay narrow on purpose. Each row gives the exact
message or event code, what it means, the severity (none pages), the first read-only check,
the exact fields the line carries, and why the projection stays narrow. Find a
line with the message **contains** filter from
[Find a request](#find-a-request). Read-only checks only: a Workers Logs
search, a `SELECT`, or a source file.

| Message | Meaning | Severity | First read-only check | Fields carried | Why fields stay narrow |
| --- | --- | --- | --- | --- | --- |
| `moderator recompute lookup failed` | The Discord member-role lookup answered non-OK, including a 404 whose Discord error code is not 10007 (`src/roles.ts:70` via `fetchMemberRoles`). The lookup returns null so the flag stays non-moderator; sign-in continues. The same line fires from the mid-session role recheck (`src/session-role-refresh.ts`), where the outcome differs: the session keeps its stored flags and only the recheck cadence restamps. | Degrades to non-moderator; does not page. | Filter Workers Logs for the message and `guild_id`, then split by `status` (a 429 or 5xx points at Discord or wire health; a 401 or 403 points at the bot credential configuration; a 404 here points at the configured guild id, since a genuine unknown-member 404 carries code 10007 and logs no line); then read `src/roles.ts` to confirm the non-OK branch. | `status`, `guild_id` | Non-moderator degrade: carries the guild scope and HTTP status only, never the member user ID, role list, or bot credential. A 404 with code 10007 (Unknown Member) returns the same non-moderator result silently with no line. |
| `moderator recompute lookup returned non-JSON` | Discord answered with a non-JSON edge body (`src/roles.ts:78`). Treated as a failed lookup, not a crash; the flag stays non-moderator and sign-in continues. Mid-session (the role recheck in `src/session-role-refresh.ts`) the stored session flags stand instead, as in the row above. | Degrades to non-moderator; does not page. | Filter Workers Logs for the message and `guild_id` over the window; then read `src/roles.ts` to confirm the non-JSON branch. | `guild_id` | Non-moderator degrade: same narrow projection as the row above; no member identity or credential is logged. |
| `moderator recompute lookup transport failed` | The role lookup's fetch rejected (wire failure, abort, or Discord budget timeout) before Discord answered (`recomputeModerator` catch in `src/roles.ts`). Exactly one line per degraded lookup: answered paths already warned inside `fetchMemberRoles`, so they never reach this catch, and a valid-JSON body with no object shape degrades to empty roles at the shape guard instead of throwing. The flag stays non-moderator and sign-in continues. | Degrades to non-moderator; does not page. | Filter Workers Logs for the message and `guild_id` over the window and split by `exception`: `TimeoutError` (the `DiscordHttpTimeoutError` name) points at Discord or wire latency, other classes at the fetch transport. Then read `src/roles.ts` to confirm the catch. | `exception` (error name only, never the message, which can carry wire detail), `guild_id` | Non-moderator degrade: same narrow projection as the rows above; never the member user id, role list, or bot credential. A 404 with code 10007, a blank allowlist and a blank bot token still degrade with no line at all. |
| `session role recheck lookup transport failed` | The mid-session recheck's Discord fetch rejected before Discord answered (`src/roles.ts` via `src/session-role-refresh.ts`). The lookup is inconclusive: the session keeps its stored member/moderator flags, the five-minute cadence restamps, and the request proceeds. | Keeps stored flags; does not page. A sustained run means Discord role changes stop landing until Discord answers again, bounded by each session's 24-hour lineage cap. | Filter Workers Logs for the message and `guild_id` over the window; split by `exception` (`TimeoutError` points at Discord or wire latency, other classes at the fetch transport). | `exception` (error name only), `guild_id` | Same narrow projection as the rows above; never the member user id, role list, or bot credential. |
| `session role recheck failed; keeping stored session bits` | The refresh machinery itself failed after the session row had already authenticated (`src/session-role-refresh.ts`): a store error, or a schema predating the `roles_checked_at` column. The request authorizes from the stored flags and the cadence does not restamp, so the next authorizing read retries. | Keeps stored flags; does not page. A sustained run means rechecks are not landing: check store health and migration state. | Filter Workers Logs for the message; split by `exception`. Confirm `roles_checked_at` exists on `web_sessions` (migration 1033) and read `/up` for `pending_migrations`. | `exception` (error name only) | Class-only by construction; the refresh boundary logs nothing about the member, the session, or credentials. |
| `http.untrusted_host` | Host or URL host did not match the trusted `APP_URL` hostname, the URL was invalid, or `APP_URL` was invalid (`src/trust-hosts.ts`). Branded DB-free 404 before routing; no-store, private. | Warn only, no page. `retryable: false`: replaying the same refused request will not help. | Filter saved Workers Logs by `event` and validated `request_id`, joining the matching `http.request` 404; read `src/trust-hosts.ts` and compare the configured `APP_URL` with the approved proxy configuration, without sending a request. | `event`, optional validated `request_id`, fixed `next_action: check_app_url_and_proxy_host` | No Host, URL, header, body, cookie or member identity; only the fixed remediation and existing correlation ID. |
| `Home session unavailable; serving as guest.` | The homepage session read or rotation failed with a classified database outage, a plain `Error` from the pre-rotation session-store read, or a normalized rotation error (`src/index.tsx:502`). The homepage serves as guest with the session-unavailable treatment; the funnel stays up. | Degrades to guest; does not page. | Filter Workers Logs for the message on `/`; then `SELECT count(*) FROM web_sessions` to confirm the table is readable, and check database health with the [alert runbook](runbook-alerts.md). A revoked or expired row returns null guest without this line. | `exception` (constant `SessionReadFailure` only) | Privacy fail-closed: carries a fixed diagnostic only, never the driver message, which can hold DSN fragments or session identifiers, and never a token or row. |

### Join journey warnings

Two `console.warn` lines are join-scoped (the attempt write in
`src/join/service.ts`, the token-exchange line in
`src/join/route-callback.ts`); the other five come from the shared throttle
path (`checkJoinThrottle` in `src/join/service.ts`, `throttleGuard` in
`src/throttle.ts`). None pages: fail-open admits, the prune and the attempt
write are best-effort work that never changes the member's outcome, refusal
telemetry counts 429s the throttle already answered, and the token-exchange
line always accompanies a recovery page the member already sees. Promoting
the attempt-write failure to `error.alert`
was considered and rejected: the request itself succeeded, so a page would
alarm on an analytics gap. The attempt-write and token-exchange lines carry
`request_id` only when it passes validation. The prune line carries
neither a request ID nor a route field, so correlate that line by time
window; the throttle-store and refusal lines carry the throttle (route)
name, so split those by `throttle`.

| Message | Meaning | Member impact | First read-only check | Fields carried |
| --- | --- | --- | --- | --- |
| `Join throttle prune failed; keeping the decided verdict.` | The best-effort expiry delete on `web_throttle_hits` threw, or was still pending after its 2 s wait, after the admit/refuse verdict was already decided (`checkJoinThrottle` in `src/join/service.ts`). A transaction-local 2 s statement timeout cancels a slow `DELETE` in Postgres, independently of the caller timer. Shared helper: the same line fires for join, login, events reads, profile writes and every other throttled POST (via `throttleGuard` in `src/throttle.ts` and profile-write admission in `src/profiles/routes-admission.ts`), so a sighting is not evidence of join traffic. An expired wait logs once with `exception: ThrottlePruneDeadline`; late settlements cause no second warning. | None on this request. Expired rows wait for a later pass; every request retries one bounded 1,000-row skip-locked batch. | `SELECT count(*) FROM web_throttle_hits WHERE at < now() - make_interval(mins => 5)` across passes: a spike that drains is healthy; a count that grows pass over pass points at database write/lock health (see the [alert runbook](runbook-alerts.md)). Correlate by time window across all throttled routes, not just `/join/callback`. A burst of `ThrottlePruneDeadline` means database writes are stalling. | `exception` (class name only, never the message, which can quote statement bindings; `ThrottlePruneDeadline` on an expired wait) |
| `Throttle store unavailable; allowing the request.` | The throttle store handle was null (no `THROTTLE_STORE` seam and no database URL, or a null join store), so `checkJoinThrottle` admitted without counting (`src/join/service.ts`). Shared helper: the same line fires for the generic middleware and the join funnel. Profile writes never reach this branch (no URL admits in `src/profiles/routes-admission.ts` without calling here), so a profile-write allow leaves no line. | None on this request: admitted, no hit recorded. A lone sighting off-edge (local run, test) is the expected DB-free degrade; a burst in a deployed environment points at store provisioning. | Filter logs for the line and split by `throttle` (route name only): every throttle warning at once points at the store, one throttle at its caller. | `throttle` (route/throttle name only; never the client segment, which is a member IP or Discord ID) |
| `Throttle store failed; allowing the request.` | Resolving the throttle store rejected, or the verdict transaction threw with a non-55P03 error, so `throttleGuard` admitted without counting (`src/throttle.ts`). Exactly one line per allow: the verdict transaction never warns before rethrowing, and the null-store allow already warned inside `checkJoinThrottle`. The 55P03 lock-busy path is a refusal, not an allow: it answers 429 and emits `throttle.refused` telemetry instead of this line. | None on this request: admitted, no hit recorded. | Filter logs for the line and split by `throttle` and `exception`; then check database health with the [alert runbook](runbook-alerts.md). The join funnel and profile-write admission use their distinct structured codes below, never this shared-guard line. | `throttle`, `exception` (class name only, never the message, which can quote statement bindings) |
| `throttle.refused` | A human-route throttle guard answered 429 (`throttleGuard` in `src/throttle.ts`): over-budget or 55P03 lock-busy, middleware or in-handler form, across the auth, write, admin-write and events-read budgets. Every refusal takes a token from the isolate's in-memory bucket (burst 20, one refill per 3 s); overflow folds into `throttle.refused.shed` below. The 429 itself is unchanged. The direct join funnel, profile writes and RSVP verdicts keep their own paths (see `docs/throttling.md`) and do not emit this line. | None on this request beyond the 429 the throttle already answered: warn only, no page. A 429 here is the throttle doing its job, not an outage. | Filter logs for the line and split by `throttle` (route name only): one throttle spiking points at that route's callers — a burst on `qa-login` inside one window locks out that runner's logins, a burst on `admin-write` can 429 sibling admin writes from the same IP (see `docs/throttling.md`); every throttle at once points at spray. Add the `throttle.refused.shed` `dropped` counts for the same isolates, and correlate with `http.request` 429 volume on the throttled routes. | `throttle` (route/throttle name only; never the client segment, which is a member IP), `outcome` (`rate_limited`) |
| `throttle.refused.shed` | The guard's refusal-log bucket was spent, so refusals folded into the bounded shed signal instead of warning per refusal: at most one warn per 3 s refill window per isolate. The `dropped` count is the refusals dropped since the previous shed emit. Pending drops flush only on a later tokenless refusal, not on idle or token-bearing refusals, and disappear on restart; the sum is a lower bound over the isolate's lifetime, not an exact per-window total. | Warn only: no page. Shed volume is the signal, not an outage. | Sum `dropped` across `throttle.refused.shed` warns for the window and add the `throttle.refused` warns for the same isolates; a climbing shed sum with flat refused warns is a sustained flood over the log budget. Correlate with `http.request` 429 volume on the throttled routes. | `dropped` (count only). Never identity, bucket, or body. |
| `join attempt write failed` | The `join_attempts` analytics transaction threw, or was still pending after its 2 s caller wait. The row may be missing; the request outcome stands (`recordAttempt` in `src/join/service.ts`). A transaction-local 2 s statement timeout cancels a slow `INSERT` in Postgres, independently of the caller timer. A connection/transport stall can still let a row land late. An expired caller wait logs once with `exception: AnalyticsWriteDeadline`; late settlements cause no replay or second warning. | No change to the journey outcome. Analytics adds at most 2 s of waiting; other callback work has its own latency. The gap shows only in `join_attempts` counts. | `SELECT outcome, count(*), max(created_at) FROM join_attempts WHERE created_at > now() - interval '1 hour' GROUP BY outcome`, then compare against `http.request` volume on `/join/callback` for the same window; a gap inside one window matches the warn timestamps. A burst of `AnalyticsWriteDeadline` means database writes are stalling, not that Discord is down. If writes never resume, route database insert health to the authorized operator. Never replay a member join to investigate. | `exception` (class name only, never the message, which can quote the live token or statement text), `outcome`, `request_id` (only when it passes validation) |
| `discord token exchange failed on the join journey` | One bounded line for three triggers in `src/join/route-callback.ts`: oversized code/state gated before throttle spend (`:57-60`) and refused in the existing recovery branch (`:142-153`), an invalid-state branch (`:188-209`: state cookie missing or mismatched, journey already consumed or expired, missing `code`, failed store acquisition, or an unclassified consume error), or a token-exchange/user-fetch throw classified by `failureMeta` (`src/discord.ts`). Classified `journeys.consume` outages rethrow (`src/join/route-callback.ts:156-163`), never reaching this line or its `InvalidState` class. The `storeFor().catch(() => null)` acquisition fallback remains unchanged (`:154-155`). | The member already sees the matching recovery page: expired-link retry, or the Discord-down 503. A classified consume outage instead reaches the shared branded maintenance 503 (`internalErrorHandler` → `databaseUnavailable` in `src/error-responses.tsx`), before any Discord exchange or session issuance. | Filter logs for the line and split by `kind` and `outcome`, not by `outcome` alone. `provider_outage`/`rate_limited`/`transport_failure` with `outcome: error` point at Discord or wire health; `expired_grant` with `outcome: expired` is a spent or replayed approval. `provider_reject` with status 400/401 (for example `invalid_client` after a secret rotation, or `invalid_request` from a bad redirect URI) points at `DISCORD_CLIENT_ID`/`DISCORD_CLIENT_SECRET` and the registered redirect URI, not at Discord health. `unknown` with a null status is an app-side throw. For `InvalidState`, distinguish missing/mismatched/spent state from the remaining acquisition or unclassified-consume fallback; the line alone cannot identify a database outage. Classified consume outages instead show `http.request` 503 on `/join/callback` and the shared rate-limited, class-only `error.alert` when eligible (`internalErrorHandler` in `src/error-responses.tsx`, via `alertRequestError` in `src/alerts.ts`): check database health via the [alert runbook](runbook-alerts.md), not Discord availability. Never replay a member join to investigate. | `exception` (class only, never the message, which can quote the secret), `kind`/`status` (exchange-throw site only), sanitized `source`, `outcome`, `request_id` (only when it passes validation) |

### Correlated admission degradation

The join/profile throw-to-allow paths emit one single-line JSON warning per
failure. These diagnose an existing fail-open policy; they do not authorize a
new retry, bypass or policy change. Null stores, healthy admissions, charged hits,
busy/over-budget refusals and classified join database outages retain their
existing behavior and do not emit these codes. Profile writes with no configured
database remain silent. The host-refusal code has its canonical row above.

| Code | Meaning | Bounded JSON fields | Recovery and first read-only check |
| --- | --- | --- | --- |
| `join.throttle.store_failed` | Join store resolution or its throttle verdict threw an unclassified failure; admission continued without a counted hit (`src/join/route-shared.ts`). Classified database outages still throw to the existing 503 instead. | `event`, `throttle: join`, `exception` (fixed built-in class category or `unknown`), optional validated `request_id` | `retryable: false` for the admitted action: do not replay a join to diagnose a missed count. `next_action: inspect_throttle_store`: Filter saved logs by this event, then join `request_id` to `http.request`; inspect the caller and approved database configuration read-only. |
| `profile.throttle.store_failed` | Profile throttle threw; admission continued to the unchanged owner check (`src/profiles/routes-admission.ts`). An owner may save; a non-owner still cannot. | `event`, `throttle: profile-write`, `exception` (fixed built-in class category or `unknown`), optional validated `request_id` | `retryable: false` for the admitted action: do not replay a profile write. `next_action: inspect_throttle_store`: Filter saved logs by this event and join `request_id` to `http.request`; inspect the throttle configuration and caller read-only, not member rows. |

`retryable` and the throttle `next_action` values above are runbook guidance,
not extra log fields. Host refusal carries its fixed `next_action` at runtime.
Every new warning's normalized JSON is below 512 characters: fields are fixed
except the validated request ID (Ray ID or ULID, at most 26 characters). Error
categories never read `.name`, `.constructor`, messages, stacks or causes; subclasses
use their built-in category (other Error subclasses use `Error`), and other thrown
values use `unknown`. A missing
or invalid context request ID is omitted, never generated or recovered from a
header at the warning site. When present it matches the response `x-request-id`
and existing `http.request`; these warnings do not separately carry release data.
No bucket suffix, member/Discord ID, IP, Host, URL, header, credential, cookie or
body is logged. The earlier shared throttle warnings are unchanged and are not
duplicated by these catches.

Replay the logger-capture, real Hono admission and Kit-forwarding fixtures
offline, without a database or network:

```sh
npx vitest run test/admission-degradation-observability-acceptance.test.ts --reporter=json --outputFile=/tmp/admission-observability.json
```

The native Vitest JSON summary records named cases, statuses, passed/failed/pending
counts and failure details. Only zero failures with every named case executed is
positive evidence. The explicit output path keeps generated reports out of the
source tree. Repeating this command changes no runtime configuration or data.

### Kit session-bridge and auth-status probe warnings

Four `console.warn` lines from the Kit hook dispatch
(`src/route-ownership.ts`). None pages: the bridge line is a designed
guest-equivalent render or fail-closed refusal, the probe line is an
optional cookie skipped on an already-authorized response, the
rotation line is a failed sliding renewal on an already-rendered member
page, and the admin renewal line is its moderator twin on an
already-rendered admin page. No line carries `request_id`, route, or cookie values, so correlate
by time window plus route/status evidence per
[Find a request](#find-a-request): never request cookie values and never
invent request correlation fields.

| Message | Trigger | Member impact | Severity | First read-only check | Fields carried | Security boundary |
| --- | --- | --- | --- | --- | --- | --- |
| `kit session bridge unavailable; rendering without locals.` | The optional read-only session bridge (`sessionFor`) rejected after a Kit ownership decision and before `resolve` (`src/route-ownership.ts`). The bridge merges one session decision into `event.locals`; on failure locals stay guest-equivalent and `viewerOf` names no viewer (`src/route-ownership.ts`). | Protected member contents are refused: the member-read render fails closed with the bridged (unknown) viewer (`test/kit-member-dispatch.test.ts`). Public Kit pages render as guest. | No page. Guest-equivalent render or sanitized refusal is the designed outcome, not an outage signal on its own. | Filter the exact message over the incident window; join by time window to `http.request` route/status (member-route refusal). Confirm effective ownership in `ROUTE_MANIFEST` (`src/route-ownership.ts`) via `decideRoute`/`decideOwner`, and read the bridge/session configuration in `src/kit-session.ts` and [`SESSION_SECRET`](config.md#session_secret-strength-and-rotation). Store-outage warns from the bridge/session legs themselves live in [Kit session-store outage warnings](#kit-session-store-outage-warnings). | `exception` (class name only, never the message) | The bridge session read runs outside the member-read boundary (it is not member data); the render stays inside it, so protected contents are refused after bridge failure. Never request cookie values to investigate. |
| `kit auth-status probe unavailable; rendering without probe cookie.` | The optional probe-cookie provider (`authStatusCookieFor`) rejected after the response was already rendered: `GET`, status 200, `text/html`, with authenticated locals, on an `/admin` document (moderator locals), a released full homepage, or a released full member document (`/leaderboards/members`, `/profile`, `/members/:user`) (`src/route-ownership.ts`; signer `kitAuthStatusCookieFor`, `src/kit-session.ts`). | None on authorization: the successful admin HTML response is served as rendered, without the probe cookie (`test/kit-member-dispatch.test.ts`). Other responses never call the probe. | No page. A missing optional cookie is not a privilege change, and probe failure never implies de-authentication. | Filter the exact message over the incident window; correlate by time window to the successful `GET` for `/admin`, `/`, or the member document. Confirm the probe preconditions and the manifest `enabled` flag in source. Never request cookie values; do not invent request correlation fields. | `exception` (class name only, never the message) | The probe cookie decorates an already-authorized response: probe failure retains that response and never removes authentication. Carries the exception class only, per [privacy and boundaries](#privacy-and-boundaries). |
| `kit document rotation unavailable; rendering without renewal.` | The sliding renewal threw after released authenticated HTML: `GET /` (200, not a data request) or `GET /e/:key` (200 or 403, except the attendees-live fragment re-read) (`renewHome` and `releasedEventDetailRenewsSession` in `src/route-ownership.ts`). Only a store failure throws — expected non-rotations return null instead (`src/kit-session.ts`). | None on the served page: the released home or detail page stands as rendered, without renewal (`test/kit-event-detail-session-renewal.test.ts`). The old row stays live — rotate is one atomic statement — so the next rotating read retries with the live bearer. Only released eligible GET documents renew; refused home reads and HEAD do not. | No page. A skipped sliding renewal is not a de-authentication: the live bearer keeps its remaining lifetime and the next rotating read renews it. | Filter the exact message on the Kit Worker over the incident window. Use method, route and status from the Worker invocation or the reported response when available (GET `/` 200 or `/e/:key` 200/403). Confirm the route-specific gate in `renewHome` or `releasedEventDetailRenewsSession` in `src/route-ownership.ts`; then `SELECT count(*) FROM web_sessions` to confirm the table is readable, and check database health with the [alert runbook](runbook-alerts.md); a shared store failure also warns on the admin twin `kit admin renewal unavailable; rendering without renewal.` row below. Never request cookie values; do not invent request correlation fields. | `exception` (class name only, never the message) | Renewal re-verifies the presented bearer — forged locals rotate nothing (`test/kit-event-detail-session-renewal.test.ts`) — and a failed renewal mints nothing: the live row stays live and the authorized page stands. Carries the exception class only, per [privacy and boundaries](#privacy-and-boundaries). |
| `kit admin renewal unavailable; rendering without renewal.` | The rotating admin renewal (`adminRenewalFor`) threw after Kit released a `GET` response for an authenticated moderator: a 200 or 404 HTML admin document or a 301 from either legacy event alias (`/admin/events/create` and `/admin/events/:key/edit`). `releasedAdminRenewsSession` (`src/route-ownership.ts`) checks the response before renewal. Only a store failure throws — expected non-rotations (non-moderator, anonymous, unverifiable bearer, grace read, lost race) return null instead (`kitAdminRenewalFor`, `src/kit-session.ts`). | None on the served page: the released admin page or redirect stands without renewal (`test/kit-admin-session-renewal.test.ts`; a 404 likewise, `test/kit-admin-renewal-404.test.ts`). The old row stays live — rotate is one atomic statement — so the next rotating admin read retries with the live bearer. HEAD requests, guest bounces, 403s and 503s leave the bearer as is. | No page. A skipped admin renewal is not a de-authentication: the live bearer keeps its remaining lifetime (the 24h lineage cap is unaffected) and the next rotating admin read renews it. | Filter the exact message over the incident window; join by time window to `http.request` (GET `/admin` route, 200/404, or the exact alias, 301) and check the sibling `kit document rotation unavailable; rendering without renewal.` row above, since a shared store failure warns on both. Confirm the renewal preconditions in `releasedAdminRenewsSession`, then `SELECT count(*) FROM web_sessions` to confirm the table is readable, and check database health with the [alert runbook](runbook-alerts.md). Never request cookie values; do not invent request correlation fields. | `exception` (class name only, never the message) | Renewal re-verifies the presented bearer — forged locals with a tampered bearer rotate nothing (`test/kit-admin-session-renewal.test.ts`) — re-reads the live row and re-gates on its moderator bit, and a failed renewal mints nothing: the live row and authorized response stand. Carries the exception class only, per [privacy and boundaries](#privacy-and-boundaries). |

Kit rollout context: admin shells and manifest-`enabled` rollback in
[Kit admin shells](moderator-admin-guide.md#kit-admin-shells-shipped-join-attempts-pair-kit-served);
artifact and log hygiene in
[Kit journey, visual and performance parity gates](kit-parity-gates.md#security);
moderator authority and role-removal residuals in the
[threat model](threat-model.md#moderator-authority)
([residuals](threat-model.md#gaps-and-residual-risks)).
Ownership flags, response behavior and the log privacy contract are unchanged
by this section.

### Kit session-store outage warnings

Four `console.warn` lines cover the session-store failures on the stale-tab
probe and the Kit read-only session legs: one from `GET /auth/status`
(`src/auth-status.ts`), three from the Kit session module
(`src/kit-session.ts`). None pages: each line accompanies the member-visible
outcome the member already sees (the 503 probe body, an indeterminate Kit
render, a guest events list), and an outage is never reported as a logout.
The probe leg carries the validated `request_id`, which joins to the
`http.request` line; the Kit legs carry the exception class only (no Hono
request context, like the bridge/probe lines above), so correlate those by
time window per [Find a request](#find-a-request). At most one line per leg
per request: a `store.get` failure warns once via the inner
`resolveRequestSession` line, never twice, and success, expected-null guest
reads (unknown token, missing or tampered cookie, expired/revoked row) and
no-secret UNKNOWN stay silent by design.

| Message | Meaning | Member impact | First read-only check | Fields carried |
| --- | --- | --- | --- | --- |
| `auth status store unavailable` | The session store could not be acquired or read on `GET /auth/status` (`console.warn` in `src/http/auth-status.ts`): `storeFor`, `isActive` or `get` threw. | The 503 `{authenticated:false}` body; stale-tab probes treat non-success as unknown, never as a logout signal. | Search logs for the line and join by `request_id` to the matching `http.request` 503 on `/auth/status`; then `SELECT count(*) FROM web_sessions` to confirm the table is readable, and check database health with the [alert runbook](runbook-alerts.md). | `exception` (class only), validated `request_id` |
| `kit session store unavailable` | The session read threw in `resolveRequestSession` (`console.warn` in `src/kit-session.ts`). | The Kit render goes indeterminate (`unknown`), never a false logout; the return journey is unaffected. | Filter logs for the exact message over the incident window and join by time window to `http.request` (Kit routes rendering indeterminate); then `SELECT count(*) FROM web_sessions` to confirm the table is readable, and check database health with the [alert runbook](runbook-alerts.md). | `exception` (class only, never the message, token, cookie, or member identity) |
| `kit session bridge store unavailable` | The session store could not be acquired in `kitSessionBridge`, before any read ran (`console.warn` in `src/kit-session.ts`). | UNKNOWN with the return journey kept: public Kit pages render as guest, protected member contents are refused. | Same store check as the row above, joined by time window to `http.request` (Kit routes). A `store.get` failure instead warns once via the `kit session store unavailable` line above, never this one. | `exception` (class only, never the message, token, cookie, or member identity) |
| `kit events session store unavailable` | The session store could not be acquired in `kitEventsSessionFor`, before any read ran (`console.warn` in `src/kit-session.ts`). | Null viewer bits: the native Kit events list renders as guest with no drafts. | Same store check as the rows above, joined by time window to `http.request` (the Kit events list). A `store.get` failure instead warns once via the `kit session store unavailable` line above, never this one. | `exception` (class only, never the message, token, cookie, or member identity) |

### Kit public-read 503 alerts

Eight throw legs across four Kit public-read loads emit the leak-free
`error.alert` diagnostic before answering the branded 503
(`src/kit-events.ts` database handle and page-model reads,
`src/kit-past-events.ts` database handle and list reads,
`src/kit-event-states.ts` database handle and event lookup,
`src/events/kit-detail.ts` database handle and event lookup on the wired
`/e/:key` Kit load). Each leg
alerts once per distinct `class@route` fingerprint (muted five minutes per
isolate, like every `error.alert`); the `request_id` carries the dispatch's
served id (the validated `cf-ray` when one arrived, else the minted ULID) —
the same value the branded 503 page shows as its Support reference and the
response carries as `x-request-id` — and is absent only when the binding ran
without locals, which never happens on the Kit branch.
These Kit routes never emit the `http.request` line (Hono's request log
runs only for Hono-dispatched requests), so correlate by the `request_id`
value plus time window and route — never expect an `http.request` join
here. Response bodies and headers are byte-stable: the binding ignores the
thrown message. Two cancelled-page degrades warn instead of alerting (one
per `/e/:key` twin). Find
an alert with the message **contains** filter from
[Find a request](#find-a-request) on `"event":"error.alert"` plus the
route, or the warn by its exact message. Read-only checks only: a Workers
Logs search, a `SELECT`, or a source file.

| Message | Meaning | Severity | First read-only check | Fields carried |
| --- | --- | --- | --- | --- |
| `error.alert` with `route: /events` | A code bug (no branded status) threw from the events-list database handle or page-model read (`loadEventsPage` in `src/kit-events.ts`). | Fails closed with the branded 503 (`Events temporarily unavailable`, `private, no-store`); pages via the existing `error.alert` Tail Worker path, no new paging. | Filter `error.alert` by `route: /events` and split by `exception`; then check database health with the [alert runbook](runbook-alerts.md). | `fingerprint` (`ExceptionClass@/events`), `exception`/`error_class` (class only), `method: GET`, validated `request_id` |
| `error.alert` with `route: /events/past` | A code bug threw from the past-archive database handle or list read (`loadPastArchivePage` in `src/kit-past-events.ts`). | Fails closed with the branded 503, same paging as above. | Filter `error.alert` by `route: /events/past` and split by `exception`; then check database health. | Same shape with `route: /events/past` |
| `error.alert` with `route: /e/:key` | A code bug threw from the wired Kit event-detail database handle or event lookup (`resolveKitEventDetail` in `src/events/kit-detail.ts`); the state twin (`resolveEventState` in `src/kit-event-states.ts`) emits the same line. | Fails closed with the unavailable outcome (503, `private, no-store`), same paging. | Filter `error.alert` by `route: /e/:key` and split by `exception`; then check database health. | Same shape with `route: /e/:key` |
| `Event alternatives unavailable; serving the empty list.` | The cancelled-event alternatives lookup threw (`relatedFn` in `src/events/kit-detail.ts` or the `src/kit-event-states.ts` twin); the 410 page still serves with an empty list. | Degrades to an empty list; does not page. | Filter logs for the exact message over the window and split by `exception`; then check database health. | `exception` (class only, never the message, which can carry SQL or wire detail), validated `request_id` |

Silent by design around these lines: branded throws (any numeric `status`)
pass through with no new alert; null database handles answer the branded
503 silently; session/journey fail-open legs serve the anonymous list
silently; the 404-path suggestions degrade (`suggestionsFn`) stays silent
because forged and unknown keys already miss, so warning there would fire
on probe traffic during an outage.

Agent check (fixtures only, proves fire/silent per branch):

```sh
env -u DATABASE_URL -u AUDIT_IMPORT_TEST_DATABASE_URL \
  -u LEGACY_DATABASE_URL -u BOT_DATABASE_URL \
  npx vitest run test/kit-public-read-503-alerts-acceptance.test.ts \
  test/kit-public-read-503-alerts-pins.test.ts
```

### Auth sign-in warnings

This section documents one auth-scoped `console.warn` line (the oversized
code/state refusal in `src/auth/routes.ts`), not every auth-scoped line.
It never pages: the refusal keeps today's generic `/?n=signin_failed`
redirect, so the member already sees the outcome. The
replayed/invalid-state branch stays silent and unchanged. Correlate by the
validated `request_id`, which joins to the `http.request` line.

A matching-state `journeys.consume` rejection classified by
`isDatabaseUnavailable` reaches the shared branded maintenance 503. The
callback rethrows to `internalErrorHandler`, which calls `databaseUnavailable`.
See the [auth callback](../src/auth/routes.ts) and
[error responses](../src/error-responses.tsx). No `signin_failed`/`signin_denied`
redirect or callback warning is emitted, and no Discord exchange, guild join
or session issuance runs. The failed admission leaves auth state and return
cookies intact. Correlate `http.request` 503 on `/auth/discord/callback` with
the shared rate-limited, class-only `error.alert` when eligible
(`src/alerts.ts:100-123`), then check database health via the
[alert runbook](runbook-alerts.md). Failed store acquisition and
unclassified consume rejections retain the existing stray fallback. Never
request callback URLs, state, code or cookies to investigate.

| Message | Meaning | Member impact | First read-only check | Fields carried |
| --- | --- | --- | --- | --- |
| `discord sign-in failed` with `exception: OversizedOAuthParams` | Oversized `code`/`state` on `GET /auth/discord/callback` refused before throttle spend or any journey consume, exchange, or session work. | The generic sign-in failure redirect (`/?n=signin_failed`); the state, next and intended cookies survive for the next real hit. | Filter logs for the message with `exception: OversizedOAuthParams` and compare against `http.request` volume on `/auth/discord/callback`. A burst with no matching Discord-side change points at probing, not at Discord health. Never replay a member sign-in to investigate. | `exception` (class only, never `InvalidState`, never the refused values), validated `request_id` |

### CSP report warnings

The session-free sink (`src/csp-reports.ts`) logs at warn level and always
answers an empty no-store 204 with no session, cookie or DB read. The rows
below cover the oversize diagnostic, the sampled malformed-input accounting
and the body-read failure diagnostic; `csp.report.violation` keeps its
contract in [Privacy and boundaries](#privacy-and-boundaries). All four
warning keys share one per-isolate token bucket (burst of 20, one refill per
3 seconds); a drop that finds the bucket empty folds into the bounded
`csp.report.shed` signal instead of logging, so a warning drought during a
burst means the budget was spent — it does not prove the input stopped.

| Message | Meaning | Member impact | First read-only check | Fields carried |
| --- | --- | --- | --- | --- |
| `csp.report.dropped_oversize` | The sink refused a body larger than the 8,192-byte cap (`MAX_CSP_REPORT_BYTES` in `src/csp-report-body.ts`) before parsing. Benign: a misconfigured page or extension emitting a large report. Attack: an oversize flood spending the shared per-isolate log budget to hide real `csp.report.violation` lines. | None: every sink path answers 204. | Filter Workers Logs message/text with `csp.report.dropped_oversize` over the window and compare with `http.request` volume on `POST /csp-reports` and the `csp.report.violation` rate; then cross-check the [CSP report log budget](config.md#csp-report-log-budget) (burst of 20, one refill per 3 seconds, shared by all four sink warning keys) and any shed signal where present. Budget-exhausted drops fold into the bounded `csp.report.shed` signal, so a violation drought during an oversize burst may mean the shared per-isolate budget was spent; it does not prove violations stopped — also check `CSP_REPORT_SAMPLE_RATE` (sampled-out reports consume no token) and that the burst reached the burst cap of 20. | `bytes` (number only: the declared length when refused unread, otherwise observed bytes including the discarded overflow chunk; never the body, a URI, or member identity) |
| `csp.report.malformed` | The sink received a non-empty body that is no recognisable report (unparseable bytes, valid JSON of another shape, a `{"csp-report": [...]}` list, or a non-`csp-violation` typed envelope) and the sample gate admitted it (`src/csp-reports.ts`). Empty bodies stay silent without spending. Benign: a misconfigured emitter; attack: a junk flood spending the shared budget. | None: every sink path answers 204. | Filter Workers Logs message/text with `csp.report.malformed` over the window and compare with `http.request` volume on `POST /csp-reports` and the `csp.report.violation` rate; then cross-check the `csp.report.shed` signal and `CSP_REPORT_SAMPLE_RATE` (sampled-out input consumes no token). A malformed burst with flat violations points at a junk emitter, not at page breakage. | `bytes` (number only: observed bytes; never the body, a URI, or member identity) |
| `csp.report.sink_failed` | The sink's capped body read threw before parsing (`src/csp-report-body.ts` rethrows; `src/csp-reports.ts` accounts it), so no report could be extracted. A mid-body abort lands here; only a stall that outlasts the 1-second body deadline still degrades to the silent empty path, and over-cap streams to the oversize diagnostic. | None: every sink path answers 204, even if the logger itself throws. | Filter Workers Logs for `csp.report.sink_failed` and split by `exception` class; a lone row is a transient read failure (often a client abort), while a burst points at request-shape or runtime read health, never at report content. Correlate by time window with `http.request` 204 volume on `POST /csp-reports`. | `exception` (class name only, never the message, which can carry body bytes; never a URI, body, or member identity) |

### Discord sign-in and guild auto-join warnings

Two `console.warn` lines in `src/auth/routes.ts` cover the ordinary-login
Discord round trip (`GET /auth/discord/callback`). Neither pages: the sign-in
line always accompanies the member-visible failure redirect, and the auto-join
line always accompanies the recovery page the member already sees. Correlate
both by `request_id` with the `http.request` record (see
[Find a request](#find-a-request)). Where a line carries an exception, it is
the class name only, never the raw error text, which can quote the client
secret or the live access token.

| Message | Meaning | Member impact | First read-only check | Fields carried |
| --- | --- | --- | --- | --- |
| `discord sign-in failed` | The token exchange (`exchangeCode`) or user fetch (`fetchUser`) threw; the failure is classified by `failureMeta` in `src/discord.ts`. Read `kind` plus `status`, not volume alone: `expired_grant` (400 plus `invalid_grant`) is a spent, replayed or timed-out approval; `provider_reject` (any other 4xx, for example `invalid_client` after a secret rotation or `invalid_request` from a bad redirect URI) points at [`DISCORD_CLIENT_ID` / `DISCORD_CLIENT_SECRET` and the registered redirect URI](config.md), not at Discord health; `rate_limited`, `provider_outage` and `transport_failure` point at Discord or wire health; `unknown` with a null status is an app-side throw. | Sign-in blocked. `rate_limited`, `provider_outage` and `transport_failure` (`isProviderOutage` in `src/discord.ts`) redirect to `/?n=signin_unavailable`; every other kind redirects to `/?n=signin_failed`. | Filter logs for the line and split by `kind` and `status`. A `provider_reject` burst with status 400/401 after a deploy or rotation points at the OAuth config above; `provider_outage`, `transport_failure` and `rate_limited` point at Discord or wire health; a lone `unknown` with a null status points at an app-side throw, so read the `exception` class. A `signin_failed` redirect on `GET /auth/discord` with no exchange line points at the login-start store: see [Login-start store failures and logout revocation](#login-start-store-failures-and-logout-revocation). On `GET /auth/discord/callback`, a store-acquisition or journey-consume failure stays silent (indistinguishable from a stray hit), so check database health directly via the [alert runbook](runbook-alerts.md). Never replay a member sign-in to investigate. | `exception` (class only, never the message, which can quote the secret), `kind`, `status`, validated `request_id` |
| `guild auto-join failed` | Adding the fresh member to the guild (`addGuildMemberDetailed` in `src/discord.ts`) returned a non-member outcome. Read `kind`: `rate_limited` is Discord throttling (a usable backoff rides to the recovery response as a `Retry-After` header); `provider_outage` is a Discord 5xx; `transport_failure` is a fetch throw; `forbidden` (403) is a bot permission problem, not an outage; `failed` is the config-shaped outcome (blank bot token, malformed guild or user id, or any other non-429/403/5xx status), so a sustained `failed` run points at [`DISCORD_GUILD_ID` / `DISCORD_BOT_TOKEN`](config.md) and the bot's guild membership, not at Discord health. | None on sign-in: the session is still issued as a non-member session and the member lands on the `/?n=join_failed` recovery page with the invite fallback; the remembered destination is re-recorded for the retry. | Filter logs for the line and split by `kind`. A sustained `failed` run points at the guild/bot config above; `forbidden` points at the bot's guild role and permissions; `rate_limited`, `provider_outage` and `transport_failure` point at Discord or wire health. Never replay a member sign-in to investigate. | `request_id`, `guild_id` (the configured guild actually used, not a member identity), `kind` |

### Login-start store failures and logout revocation

The Discord sign-in warnings and sign-out-everywhere errors come from
`src/auth/routes.ts`. Ordinary sign-out errors come from `src/auth/sign-out.ts`.
Each line accompanies a member-visible redirect or 503. Correlate by the
validated `request_id`, which joins to the `http.request` line. Where a line
carries an exception, it is the class name only, never the raw error text,
which can quote connection strings or tokens. An `issue()` returning `false`
(not a throw), stray callback hits and consent denials stay silent by design,
and the callback-consume and exchange-failure lines are untouched (see
[Auth sign-in warnings](#auth-sign-in-warnings) and
[Discord sign-in and guild auto-join warnings](#discord-sign-in-and-guild-auto-join-warnings)).
The stale-tab probe and Kit session legs have their own outage lines (see
[Kit session-store outage warnings](#kit-session-store-outage-warnings)).

| Message | Meaning | Member impact | First read-only check | Fields carried |
| --- | --- | --- | --- | --- |
| `auth login-start store unavailable` | The session store could not be acquired on `GET /auth/discord` (`console.warn`). | The generic sign-in failure redirect (`/?n=signin_failed`); no OAuth state is minted and no Discord call is made. | Filter logs for the message and compare against `http.request` volume on `/auth/discord`. A burst with no matching Discord-side change points at the session store: `SELECT count(*) FROM web_sessions` to confirm the table is readable, then database health via the [alert runbook](runbook-alerts.md). Never replay a member sign-in to investigate. | `exception` (class only), validated `request_id` |
| `auth login-start journey failed` | The one-use journey sweep or issue threw on `GET /auth/discord` (`console.warn`). An `issue()` returning `false` is not a throw and stays silent. | The same generic `/?n=signin_failed` redirect as the row above. | Same store check as the row above, plus the journey table: `SELECT count(*) FROM web_oauth_journeys` to confirm the table is readable, then database health via the [alert runbook](runbook-alerts.md). Never replay a member sign-in to investigate. | `exception` (class only), validated `request_id` |
| `logout revocation failed` | Revoking the presented session (or its auth-status lineage) threw on `POST /logout` (`console.error`; the authoritative row lives in [Failure log lines](#failure-log-lines)). | The 503 "Sign-out temporarily unavailable" body (the branded maintenance page for HTML callers); the browser cookies are not cleared. | Search logs for the line and join by `request_id` to the matching `http.request` 503 on `POST /logout`; then `SELECT count(*) FROM web_sessions` to confirm the table is readable. | `exception` (class only), validated `request_id` |
| `logout everywhere revocation failed` | Resolving the acting member or sweeping their live sessions threw on `POST /logout/everywhere` (`console.error`; the authoritative row lives in [Failure log lines](#failure-log-lines)). | The same 503 body as single logout; the browser cookies are not cleared. | Search logs for the line and join by `request_id` to the matching `http.request` 503 on `POST /logout/everywhere`; then `SELECT count(*) FROM web_sessions` to confirm the table is readable. | `exception` (class only), validated `request_id` |

### Analytics write-degradation warnings

Two `console.warn` lines mark best-effort analytics writes that rejected or
outran the 500 ms response deadline (`recordSearch` in
`src/events/search-log.ts`, `recordBoardView` in
`src/hotzones/board-log.ts`). A third line marks the dashboard's best-effort
content-gap read from the same `event_search_logs` table
(`topZeroResultSearches` in `src/events/search-log.ts`): an ordinary read
rejection warns once and the widget is omitted. None pages: no outcome here
fails the request by itself, so a missing analytics row is a dashboard gap,
never a member-facing failure.
Promoting these warnings to `error.alert` was considered and rejected for the
same reason the join attempt-write failure above stays a warning: the request
itself succeeded.

For event-search warnings, `recordSearch` is awaited before the page
continues. A rejection warning may be emitted before or after the response
continues, depending on whether the write wins the deadline race. A
`LogWriteDeadline` warning can delay the response by up to 500 ms.

| Message | Meaning | Member impact | First read-only check | Fields carried |
| --- | --- | --- | --- | --- |
| `Event search unavailable for logging; serving results without recording.` | The `event_search_logs` `INSERT` rejected, or the 500 ms response deadline fired first (`src/events/search-log.ts`). | None on this request. The results were still served; only the analytics row may be missing. | Filter logs for the exact message over the incident window; then run the shared aggregate check below. | `exception` (the rejection class name, or the fixed `LogWriteDeadline` string; never the raw error text, which can carry the DSN), `request_id` (only when the caller's ID validates) |
| `Board view unavailable for logging; serving results without recording.` | The `board_view_logs` `INSERT` rejected, or the 500 ms response deadline fired first (`src/hotzones/board-log.ts`). Member-board views queue behind the member-read boundary and write only after a released 200. | None on this request. The board was still served; only the analytics row may be missing. | Filter logs for the exact message over the incident window; then run the shared aggregate check below. | `exception` (the rejection class name, or the fixed `LogWriteDeadline` string; never the raw error text), `request_id` (only when the caller's ID validates) |
| `Event search unavailable for content-gap read; omitting the widget.` | The dashboard's zero-result-query `SELECT` rejected ordinarily (`topZeroResultSearches` in `src/events/search-log.ts`); the widget is omitted and the page still renders. A read that outruns its deadline omits silently, and a classified database outage propagates silently to the dashboard's shared 503 boundary instead of warning. | None on this request beyond the missing widget. The dashboard still serves 200. | Filter logs for the exact message over the incident window; then run the shared aggregate check below. A 503 dashboard with no such warning is the classified-outage path, not a silent ordinary failure. | `exception` (the rejection class name, with a `typeof` fallback for a non-`Error` throw; never the raw error text, which can carry the DSN). No `request_id`: correlate by incident window. |

The `exception` field tells a rejection apart from a deadline expiry: a
rejected write carries the error's class name (with a `typeof` fallback for a
non-`Error` throw), while an expired response wait carries the fixed string
`LogWriteDeadline`. The deadline is a race, not a cancellation: the write
promise keeps running after the 500 ms timer fires, so a `LogWriteDeadline`
warning may still be followed by a settled row — and if that late write then
rejects, the same request logs a second warning with the rejection class.
Never equate warning count with lost requests, and never assume one warning
per affected request.

These three lines are fail-open anonymous analytics. Do not confuse them with
the fail-closed mandatory auditing row in the table above (`Member read audit
failed; refusing contents.`): a member-data read is refused when its
`member_data_access_logs` row cannot be written, while a search or board view
is always served when its analytics row cannot. The analytics tables store
normalized dimensions (`normalized_query` on event searches;
`normalized_board_key`, `scope`, and `season` on board views) with per-row
result counts and `occurred_at` timestamps. They carry no member identity by
design, so erasure leaves them because no row belongs to a member (see [What
is retained and why](member-erasure.md#what-is-retained-and-why)). Retention,
prune batching,
and outage-time refusal policy are decided in the [retention
ledger](retention-ledger.md) and the [database-outage
contract](db-outage-matrix.md); this section changes none of them.

Shared first check for any of these lines (read-only; run no `INSERT`, `DELETE`,
replay, lock clear, or credential change to investigate):

```sql
-- Incident-window aggregates. Compare against http.request volume on the
-- serving routes over the same window; a gap inside one window matches the
-- warn timestamps. If writes never resume, route database insert health to
-- the authorized operator.
SELECT count(*), max(occurred_at) FROM event_search_logs WHERE occurred_at > now() - interval '1 hour';
SELECT count(*), max(occurred_at) FROM board_view_logs WHERE occurred_at > now() - interval '1 hour';
```

When a write line carries the serving request's validated `request_id`, join the
warning to its `http.request` by ID, not by time window. The ID travels only
when it validates: Hono-served searches and board views always carry one, and
Kit-served hotzones and members-board lines carry the validated dispatch id
their bindings forward. Kit-served event searches omit `request_id` because the
calendar model call does not forward it to the search logger; correlate those by time window and route.
Other lines without an ID failed validation or predate the plumbing. The
content-gap read line carries no `request_id` either: correlate it by incident
window. Keep raw
`normalized_query` and `normalized_board_key` values, member identity,
cookies, tokens, connection strings, and invented request IDs out of
diagnostic output: the aggregates above are sufficient, and each warning's
`exception` is a class name, never the message.

### Missing sync-queue binding warning

`event write-back due but SYNC_EVENT_QUEUE is not bound` (`src/events/sync.ts`,
`enqueueEventSync`) is a `console.warn`, not one of the `console.error` rows
above. It means the event write already committed, but this Worker did not send
the queue carrier: the function logs this line and returns the built message
without calling the queue, and its only callers (`dispatchWriteBack` in
`src/admin/writeback.ts`, `dispatchRsvpSync` in `src/events/rsvp.ts`) await it
without sending anything else. The database write remains committed while the
queue carrier was not sent.

On staging the write-back is late, not lost, as long as only the web Worker
lacks the binding. The jobs Worker (`two-web-jobs`) runs `reconcileEvents`
every 10 minutes (`wrangler.jobs.jsonc`) and re-dispatches stale events,
including published or cancelled events with `sync_revision > synced_revision`
and published events with no `discord_event_id` or unsynced RSVPs
(`src/jobs/events.ts`). Reconcile never calls `enqueueEventSync`; it dispatches
through the jobs Worker's own `SYNC_EVENT_QUEUE` binding. If the staging jobs
Worker also lacks that binding, nothing re-dispatches the carrier until the
binding is fixed: treat that case as stuck, not self-healing.

In production the same split applies after the jobs transfer: the web Worker
`two-web-next-production` owns the `SYNC_EVENT_QUEUE` producer binding
(`env.production.queues.producers`, `wrangler.jsonc`), while the jobs Worker `two-web-jobs-production` owns the
`*/10 * * * *` reconcile cron (`env.production.triggers`, `wrangler.jobs.jsonc`)
and re-dispatches through its own `SYNC_EVENT_QUEUE` binding. A production
warning is late, not lost, as long as only the web Worker lacks the binding.
If the production jobs Worker also lacks that binding, nothing re-dispatches the carrier until the binding is fixed:
treat that case as stuck, not self-healing.

| Field | Meaning and safe values |
| --- | --- |
| `eventKey` | The event whose write-back carrier was not sent |
| `request_id` | The validated HTTP request ID (`safeRequestId`: a Cloudflare Ray ID or a generated ULID) from the `http.request` line's `request_id`. Agent-events ingress write-backs (`POST /api/agent-events`, `src/agent-events/route.ts`) carry that HTTP ID, not the `request_id` in the agent response body nor `agent_event_audits.request_id`, which is a separate ingress-minted ULID (`src/agent-events/ingress.ts`). Always correlate an agent-published event via `eventKey` plus `agent_event_audits WHERE event_key = ...`; `request_id` alone only joins to the `http.request` line. Never a secret or a member identity |

A successful HTTP response is not evidence of Discord synchronization: the
request succeeded against the database, but Discord has not been told yet.

For `POST /admin/events/:key/cancel`, both the
[Kit endpoint](../web/src/routes/admin/events/%5Bkey%5D/cancel/+server.ts)
and Hono fallback call the shared
[cancellation controller](../src/admin/event-cancel.tsx). Search for the POST's
`http.request` line and use its request ID to find the write-back warning.
A transition refusal returns 422 before enqueue.

Read-only diagnostic: filter Workers Logs message/text with the exact warning
(see [Find a request](#find-a-request)) and correlate by `eventKey` and
`request_id` (the warning's `request_id` joins to the `http.request` line).
Then check whether a later sync landed: join through
`events` (`event_sync_attempts` carries `event_id`, not `event_key`):
`SELECT * FROM event_sync_attempts JOIN events ON events.id = event_sync_attempts.event_id WHERE events.event_key = '<eventKey>'`,
or compare revisions with
`SELECT sync_revision, synced_revision, discord_event_id FROM events WHERE event_key = '<eventKey>'`
(`synced_revision` catching up to `sync_revision` means reconcile recovered
it). For an agent-published event, the warning's `request_id` never matches
`agent_event_audits.request_id` (the ingress mints its own ULID for the body
and audit rows), so always find the ingress request with
`SELECT * FROM agent_event_audits WHERE event_key = '<eventKey>'`. Then compare
the deployed Workers' queue producer bindings with
`web/wrangler.staging.jsonc`: its top-level `queues.producers` block is staging
(`SYNC_EVENT_QUEUE` bound to `two-sync-event`). Production declares its own at
`env.production.queues.producers` in `wrangler.jsonc` (`SYNC_EVENT_QUEUE` bound
to `two-web-next-production-sync-event`) because bindings are not inherited, so
check the environment that served the request. If reconcile is not recovering
events, also compare the jobs Worker's bindings with `wrangler.jobs.jsonc`
(top level for staging, `env.production` for production).
Source stays unchanged: route any binding fix to the authorized Operator under
the existing contract. Never run production database tests or replay a sync
to investigate; log search, read-only `SELECT`s, source and deployed-config
reads only.

### Bot transport warnings

One signed attempt per call; the queued job owns the retry policy
(`src/bot/client-transport.ts`, header comment). The two console lines below
are emitted on the jobs Worker (`two-web-jobs`), from the queue consumer's bot
client, for `announcement.post`, `role.assign`, `event.upsert` and
`event.cancel`. The throw rows are examples, not a complete catalogue: rejected endpoints,
non-JSON or oversized bodies, malformed envelopes and unusable action results
also throw. Action-result validation can throw after the transport has logged
`bot internal action succeeded`. These failures surface as transport waits
(retries, never recorded refusals); only exhaustion surfaces as `job failed` /
`queue.failing`. None of these diagnostics pages on its own; only a terminal
`queue.failing` pages, per the
[alert runbook](runbook-alerts.md). Find a line with the message **contains**
filter from [Find a request](#find-a-request). Read-only checks only: a
Workers Logs search over the incident window, a `SELECT`, or a source file.

| Message | Meaning | Member impact | First read-only check | Fields carried |
| --- | --- | --- | --- | --- |
| `bot internal action refused` | The bot answered with a refusal envelope (`console.warn`, `src/bot/client-transport.ts:238`). Branch on `retryable`, never on the status: `in_progress` and `replayed` are both 409 with opposite answers (`src/bot/client-retry.ts:7-18`; the wire flag is authoritative, the table is only the missing-flag fallback). | Retryable (`retryable: true`): the job waits and retries with backoff (a usable Retry-After on 429 is admitted, otherwise the attempt's backoff), so the announcement, role change or event sync is late, not lost, until the carrier exhausts. Terminal (`retryable: false`): the job fails and `queue.failing` follows. | Tally the line over the incident window, grouped by `action` and `code`; then correlate one logical operation by its exact `idempotency_key` UUID. `role.assign` sends no key (natural idempotency), so those lines carry no `idempotency_key`: correlate by time window plus `action: role.assign` instead. Never a cookie, token or secret value. | `idempotency_key` (caller-supplied UUID, absent for `role.assign`), `action` (or `(unknown)`), `status` (HTTP status, informational), `code` (always in-vocabulary, see below), `retryable`, `duration_ms` |
| `bot internal action succeeded` | The bot answered `ok` (`console.info`, `src/bot/client-transport.ts:230`). `replayed: true` means the bot acknowledged a repeated idempotency key: an idempotent retry, not a fresh apply. Do not confuse it with refusal `code: replayed`, a 409 refusal code that fails closed when the wire flag is absent. | None: informational. `replayed: true` confirms the retry landed on an already-applied key (same message, same application), not a duplicate. | Tally by `action` and `replayed`, not `code`; use the refused row's key/time-window correlation rules. A `replayed: true` burst after an outage window is retries draining, not fresh traffic doubling. | `idempotency_key` (absent for `role.assign`), `action`, `status`, `replayed`, `duration_ms` |
| `bot unreachable` | The signed fetch rejected (DNS failure, connection refused, abort/timeout, or a redirect the runtime refused to hand back), thrown as a `BotTransportError` with one fixed string and the raw rejection as the structural `cause` (`src/bot/client-transport.ts:206`). Transport, never refusal: no `code` and no `retryable` were observed. | A wait, never a recorded refusal: the job retries with backoff, exactly as if the bot were down. | There is no direct line to search. On the sync path, tally `sync retry classified` with `"sync_retry_class":"BotTransportError"` over the window (see [sync-event retry-cause diagnostics](#sync-event-retry-cause-diagnostics)); on the announcement/role path, per-attempt waits emit no line at all, so check `queue.failing` for the job kind after exhaustion. Use the queue message's idempotency key when present. `role.assign` has none: correlate by incident window instead. `CallInternalAction` alone does not distinguish roles from announcements. Never use a cookie or secret value. | None in logs. The fixed string travels as the exception message only; receipts carry the class `BotTransportError`, never the raw rejection text |
| `bot answered with a redirect (3xx); not followed` | The bot answered 3xx (`3xx` is the answered status, 300-399), thrown as a `BotTransportError` (`src/bot/client-transport.ts:211`). The transport sends `redirect: manual` and never follows: a redirect would forward signed bodies and headers to an unvalidated origin. Same transport disposition as `bot unreachable`. | Same wait-and-retry as `bot unreachable`. A sustained burst points at the bot endpoint answering redirects (misconfigured base URL or a proxy in front of it), not at member behavior. | Same as `bot unreachable`: no direct line; tally `"sync_retry_class":"BotTransportError"` on the sync path, `queue.failing` after exhaustion. Then read the configured `BOT_ENDPOINT_URL` and compare it with the refused statuses. | None in logs. The status number rides in the exception message only; no `Location` target, URL or body ever does |

Three dispositions, three different shapes. A refused-but-retryable answer is
the bot saying no-for-now: it carries a `code` and `retryable: true`, and on
the sync path it also appears as `sync_retry_class: BotFailure` in the
[queue retry-cause table](#sync-event-retry-cause-diagnostics) (which uses its
own narrower cause set: `in_progress`, `rate_limited`, `internal`,
`discord_unavailable`, `upstream_timeout`, `unknown`; transport errors never
carry a code there either). An unreachable/redirect throw is the transport
saying it could not ask: no refusal was recorded, no `code` exists, and the
sync path records it as `sync_retry_class: BotTransportError`. A
`replayed: true` success is the bot saying already-applied: the operation is
done, and the line is the retry's acknowledgment, not evidence of a second
application.

Security boundary: the fixed throw strings carry no endpoint URL, request or
response body, redirect target, resolved address or runtime wording (the
redirect line carries only the 3xx status number); the raw rejection rides
structurally as `cause`, pinned by
`test/bot-client-transport-throw-redaction.test.ts`. The refused line's `code`
is `diagnosticCode(...)`: always one of the eleven known codes (`malformed`,
`unauthorized`, `stale_request`, `action_not_allowed`, `replayed`,
`in_progress`, `discord_rejected`, `rate_limited`, `internal`,
`discord_unavailable`, `upstream_timeout`) with a fixed `unknown` fallback
(`src/bot/diagnostic-code.ts:7-23`); a hostile or overlong provider code can
neither smuggle bytes nor flood the line. Neither console line carries the
provider's `request_id`, the provider's error message, the secret, signature
or nonce material, or any request body —
`test/bot-client-no-secret-log.test.ts` and
`test/bot-client-provider-metadata-redaction.test.ts` pin both. Correlation
uses the caller-supplied idempotency key (a validated UUID, never provider
input) or a time window: never a cookie, token, secret, member identity or
the unlogged provider `request_id`.

```sh
# Live stream of transport diagnostics (authorized Cloudflare access required).
# The internal-action transport runs on two-web-jobs after the handoff, not on
# two-web-next.
npx wrangler tail two-web-jobs --format json \
  | jq -c 'select(.logs[]?.message[]? | tostring | contains("bot internal action"))'

# Count refusals per code over a saved tail file
jq -c '.logs[]? | select(any(.message[]?; . == "bot internal action refused")) | .message[]? | select(type == "object")' \
  deliveries.json | grep -o '"code":"[a-z_]*"' | sort | uniq -c

# Correlate one logical operation by its idempotency key (announcement/event only)
jq -c '.logs[]? | select(any(.message[]?; tostring | contains("<idempotency-key-uuid>")))' \
  deliveries.json
```

In the dashboard (**Workers & Pages → two-web-jobs → Observability**), filter
the message/text with `bot internal action refused` (or `succeeded`) over the
incident window. Group refusals by `action` and `code`, and successes by
`action` and `replayed`; paste one exact
`idempotency_key` UUID into the filter to follow a single operation across its
attempts. These receipts count attempts, not distinct logical operations.

### Purged-server leaderboard refusals

The bot's database purged this server's data after the bot left it, so the bot
stores no leaderboard hide for it and keeps that server's boards closed for good
(two-bot-next runbook, Leaderboard hides). Neither line pages, and nothing retries early.

| Message | Meaning | Member impact | First read-only check | Fields carried |
| --- | --- | --- | --- | --- |
| `Bot refused the leaderboard hides of a purged server.` | The 10-minute `leaderboard:hides` run sent its list and the bot answered `skipped: guild_purged` (`src/jobs/leaderboard-hides.ts`). At most one line per run. | None here. The website keeps its own choices; the bot's boards for that server stay closed. | Check that `DISCORD_GUILD_ID` names the server the bot serves. If it does, the bot's operator decides whether the server is retired. | `event` (`leaderboard_hides.guild_purged`) |
| `Bot refused a leaderboard preference of a purged server.` | A profile save mirrored one member's choice and the bot answered `skipped: guild_purged` (`src/profiles/leaderboard-preference.ts`). The save counts as delivered. | None. The choice is saved on the website. | The same check as above. | `event` (`leaderboard_opt_out.guild_purged`) |

### Export omission warnings

These `console.warn` lines describe **bounded successful-export omissions or capacity evidence**, not necessarily an outage. ICS/RSS/sitemap responses remain successful (a matching conditional request may answer 304 after the collection is built), so a 200 does not prove completeness. Separate sitemap read outcomes distinguish static fallback from a successful empty read; a capacity warning marks a full bounded SQL result, not known omissions. Each row gives the exact message, meaning, first read-only
check, and fixed fields. Find a line with the message **contains** filter from
[Find a request](#find-a-request). Read-only checks only: a Workers Logs
search or a bounded `SELECT`; never replay an export to investigate. No line
carries member identity (the ICS SEQUENCE line carries public event keys,
which are URL path segments, not member data). Never add SQL, DSNs, exception
text, descriptions or member data to these diagnostics.

Sitemap fallback is still `200`, `application/xml; charset=UTF-8`,
`public, max-age=3600`, with the same seven static leaves. `Sitemap events read.`
is emitted when the handler executes, not on every cache hit; an absent log in a
sampled or cached window proves nothing. Its `ok.returned` count is the
renderable result after omission, while capacity `returned` is the raw SQL
result before omission. Neither count is an uncapped eligible-row total.

| Message | Meaning | Severity | First read-only check | Fields carried |
| --- | --- | --- | --- | --- |
| `Sitemap events read.` | Exactly one outcome per handler read (`src/seo-responses.ts:9-29`): `no_binding` means no configured database handle, `acquire_failed` means acquisition rejected, `query_failed` means the acquired read rejected, and `ok` means the query succeeded, including a genuine empty result. | No page from this line alone. Failures warn and serve static fallback; `no_binding` and `ok` are informational. `ok` with `returned: 0` proves no renderable rows in this bounded read, not an outage; check omission warnings before calling it an empty schedule. | Group by `outcome` over the incident window. For acquisition/query failures, check configured binding and database health through the authorized operator; never substitute credentials. An all-static response with no outcome record is still inconclusive because of caching, sampling or retention. | `outcome` (fixed vocabulary above); failures only: `exception: ReadFailure` (fixed generic classification, never driver text/name); success only: `returned` (renderable count, 0–1000) |
| `Event egress read reached capacity.` | The raw sitemap/feed SQL result hit `FEED_EGRESS_LIMIT` before JS filtering (`src/events/reads.ts:861-870,877-883,913-919`). The cap remains 1000; sitemap stays published-only, feeds keep their requested published/cancelled statuses and inclusive upcoming scope. Both order by `starts_at, id`. | No page: capacity evidence only, not proof of actual truncation, completeness or an exact omitted count. A 999-row result is silent; exactly 1000 and more than 1000 eligible rows are indistinguishable. | Group by `surface` over the window. Check separate malformed-row warnings; do not add a sentinel/count query, raise the cap, dump the table or replay the export. | `surface: sitemap` or `feed`, `limit: 1000`, `returned: 1000`; no truncated flag or omitted count |
| `Event egress read refused oversized stored text.` | One or more rows in the capped result carried a stored value over its SQL byte budget, so those rows were refused whole (never truncated) before the text left the database; healthy siblings shipped unchanged (`sitemapEvents` and `listFeed` in `src/events/reads.ts`). Budgets are UTF-8 bytes via `octet_length`, each a write maximum at 4 bytes per character: event key 256 bytes (both surfaces); feed only: title 400 bytes, game 400 bytes, description 4000 bytes, timezone 256 bytes, location 1020 bytes, organizer name 2000 bytes. The sitemap fetches no other stored text; the feed fetches only the columns RSS, ICS and the Markdown list render. | No page: incomplete successful export, not an outage. A refused row keeps its slot under the cap (no refill read), and a refused row that is also date-poisoned counts here once, not again as unrenderable. | Note `surface`/`skipped` over the window. Find offenders with a bounded read-only check selecting only `id` and `octet_length(...)` of the budgeted columns within the same scope (sitemap: published; feed: the requested statuses, upcoming), never the text itself, a table dump or an export replay. Do not raise the budget or truncate in SQL; repair or retire the row with the data owner. Regression check on an approved disposable database only: `npx vitest run test/sitemap-egress-text-bound.test.ts test/feed-egress-text-bound.test.ts`. | `surface: sitemap` or `feed`, `skipped` (exact refused count, 1–1000), `code: stored-text-oversized`; no text, keys, URLs or SQL |
| `listFeed skipped unrenderable rows.` | The read removed rows with an unrenderable `startsAt`/`endsAt` window, preserving good rows (`src/events/reads.ts:922-928`). A row invalid at both boundaries counts once. This does not validate builder-owned `updatedAt` or SEQUENCE and does not duplicate their warnings. | No page: incomplete successful collection, not a query failure. Fires once per read with nonzero omission, even when no valid rows survive. | Note the exact `skipped` count over the window and correlate capacity separately. Use only bounded read-only timestamp-window checks within the same status/upcoming scope; no live export replay, table dump or counter repair. | `skipped` (exact removed-row count, 1–1000; no identities) |
| `eventsRss skipped rows with non-wire timestamps.` | One or more published or cancelled RSS rows had a `startsAt` or `endsAt` outside the four-digit RSS/ICS wire year range, so those items were omitted while healthy items shipped (`src/events/feeds.ts`). | No page: incomplete 200 export (or 304 after the body is built), not an outage. | Note the bounded `skipped` count; use the published/cancelled upcoming RSS query with tie-safe timestamp windows. The diagnostic carries no event key, title or description. | `skipped` count only |
| `eventsRss excluded non-wire updatedAt from lastBuildDate.` | One or more non-wire `updatedAt` values were excluded from the RSS channel's `lastBuildDate`; affected items with wire-valid boundaries remain in the feed (`src/events/routes-feeds.ts`). The channel uses the latest wire-valid update, including pre-1970 dates, and falls back to the epoch only when none exists. | No page: metadata omission only; the feed remains 200 (or 304 after building). | Note the `skipped` count and check bounded read-only timestamp windows; do not replay the export. | `skipped` count only |
| `sitemapEvents skipped unrenderable rows.` | One or more published rows had an unrenderable window (`startsAt`/`endsAt` outside the finite JS Date range) or an `updatedAt` that is not a finite `Date`, so those URLs were dropped from `/sitemap_index.xml` while the valid rows still shipped (`src/events/reads.ts:874-905`). | No page: incomplete 200 export, not an outage. This remains one omission warning per read; capacity and the `Sitemap events read.` outcome are independent. `ok.returned: 0` plus this warning means all retrieved rows were omitted, not an empty query. Acquisition/query failures instead serve static fallback with the corresponding failure outcome. | Filter logs for the exact message over the window and note `skipped` (the exact poison count). The line carries no event keys, so do not guess which events are missing: compare the served event-URL count against the same ordered, capped input the sitemap reads (`SELECT count(*) FROM (SELECT 1 FROM events WHERE status = 'published' ORDER BY starts_at, id LIMIT 1000) AS capped`, `src/events/reads.ts:877-882`) — an unbounded published count can exceed it by intentional cap overflow, not just skipped rows — then page only that same capped 1,000-row input, ordered by `(starts_at, id)`, to find non-finite or out-of-range instants. `starts_at` and primary-key `id` are non-null, and `id` is unique (`src/db/admin-schema.ts:38,47`), so this is the sitemap's deterministic order even when the 1,000-row cap splits equal-start rows. The first page has no cursor predicate (`WITH capped AS (SELECT id, event_key, starts_at, ends_at, updated_at FROM events WHERE status = 'published' ORDER BY starts_at, id LIMIT 1000) SELECT event_key, id, starts_at, ends_at, updated_at FROM capped ORDER BY starts_at, id LIMIT 100`). Each later page uses the same capped input and resumes after the previous page's last row (`WITH capped AS (SELECT id, event_key, starts_at, ends_at, updated_at FROM events WHERE status = 'published' ORDER BY starts_at, id LIMIT 1000) SELECT event_key, id, starts_at, ends_at, updated_at FROM capped WHERE (starts_at, id) > ('<last starts_at>', <last id>) ORDER BY starts_at, id LIMIT 100`); copy `starts_at` verbatim as PostgreSQL prints it in default ISO `DateStyle` (numeric offset, full fractional seconds), and use the returned integer `id` unchanged. Reformatted timestamps or ambiguous zone abbreviations can shift the cursor and skip or repeat rows. A page shorter than 100 rows is the last. Never dump the table or re-render the export to investigate. | `skipped` (count only, no event keys) |
| `eventsIcsCollection skipped out-of-range SEQUENCE rows.` | One or more collection rows carried a stored `ics_sequence` outside the RFC 5545 wire range 0–2147483647 (`IcsSequenceRangeError`, `src/events/feeds.ts:80-83,114-120,191-194`), so those VEVENTs were dropped from `/events.ics` while the valid VEVENTs shipped byte-identically. The feed is a METHOD:PUBLISH full-state replace, so subscribers drop the skipped event while `/e/:key` still shows it as live. The single-event download instead answers 503 `Calendar revision unavailable` for the same poison row: a 503 there is not a skip. | No page: incomplete 200 export (or a 304 when `If-None-Match` matches the built collection's ETag, `src/events/routes-feeds.ts:38-39,86`), not an outage. A database failure instead fails the whole read without this line. | Use only the logged `skippedEventKeys`, never a table scan: `SELECT event_key, ics_sequence FROM events WHERE event_key IN ('<key>', ...)` confirms the out-of-range revision evidence. Subscriber impact and the only approved recovery (an explicitly approved calendar-identity migration with a new UID and subscriber transition, never lowering the counter on the existing UID) live in [Calendar wire range and exhaustion](import-events-rsvps.md#calendar-wire-range-and-exhaustion): no clamping, modulo, reset, or automatic UID change. Never reset or lower the counter, and never replay an export or sync, as a diagnostic shortcut. | `skipped` (count), `skippedEventKeys` (the skipped public event keys) |
| `eventsIcsCollection skipped rows with non-wire timestamps.` | One or more collection rows carried a `DTSTAMP`/`DTSTART`/`DTEND` instant outside the RFC 5545 wire form (non-finite, negative or expanded year; `IcsTimestampRangeError`, `src/events/feeds.ts:14-32,199-202`), so those VEVENTs were dropped from `/events.ics` while the valid VEVENTs shipped byte-identically. Same METHOD:PUBLISH full-state semantics as the SEQUENCE row above: subscribers drop the skipped event while `/e/:key` still shows it as live. The single-event download answers 503 `Calendar timestamp unavailable` only when the row passes read eligibility and reaches ICS formatting (for example, a poison `updatedAt` or finite expanded/negative-year boundary); an invalid or non-finite `startsAt`/`endsAt` that makes the row ineligible returns 404 before formatting. The 503 has no ETag or attachment header (`src/events/routes-feeds.ts:52-53,138-145`): it is not a collection skip. | No page: incomplete 200 export (or a 304 when `If-None-Match` matches the built collection's ETag, `src/events/routes-feeds.ts:38-39,86`), not an outage. A database failure instead fails the whole read without this line. | Filter logs for the exact message over the window and note `skipped` (the exact poison count). The line carries no event keys, titles or descriptions, so do not guess which events are missing: page only the same ordered, capped 1,000-row input as `/events.ics` (`src/events/reads.ts:908-918`). Run page one without a cursor (`WITH capped AS (SELECT id, event_key, starts_at, ends_at, updated_at FROM events WHERE status IN ('published','cancelled') AND isfinite(starts_at) AND isfinite(ends_at) AND ends_at >= '<now>' ORDER BY starts_at, id LIMIT 1000) SELECT event_key, id, starts_at, ends_at, updated_at FROM capped ORDER BY starts_at, id LIMIT 100`). Later pages resume within that same capped input (`WITH capped AS (SELECT id, event_key, starts_at, ends_at, updated_at FROM events WHERE status IN ('published','cancelled') AND isfinite(starts_at) AND isfinite(ends_at) AND ends_at >= '<now>' ORDER BY starts_at, id LIMIT 1000) SELECT event_key, id, starts_at, ends_at, updated_at FROM capped WHERE (starts_at, id) > ('<last starts_at>', <last id>) ORDER BY starts_at, id LIMIT 100`). Keep `<now>` fixed at the original read's cutoff on every page; copy the last `starts_at` verbatim in PostgreSQL's default ISO `DateStyle` (numeric offset and full fractional seconds) and its integer `id` unchanged. The finite-boundary and inclusive upcoming predicates match the SQL read scope; `(starts_at, id)` matches its tie-breaker even when the cap splits equal-start rows. A page shorter than 100 rows is the last. A row skipped here may also carry an out-of-range revision; that sequence skip surfaces on the next export once the timestamps are repaired. Never dump the table, repair timestamps, reset subscriber identity, or replay an export or sync, as a diagnostic shortcut. | `skipped` (count only, no event keys) |

The diagnostic pages above are tie-safe: page one has no cursor. Sitemap
and ICS pages advance by `(starts_at, id)` within their respective capped
1,000-row inputs. ICS pages also keep the feed's finite-boundary and inclusive
upcoming predicates, with one fixed cutoff, so historical rows cannot consume
its bounded pages.

### Optional-content degradation warnings

Six `console.warn` lines mark degraded optional content. The page still
returns 200 with a hidden block, fallback ranks, or a static fallback; none
of these reads fails the request. Do not triage them as page outages: join
the home-events, home-featured, and Hono-served stats warns by their
validated `request_id` to the `http.request` line and confirm the status is
200, and read counts and the widget by incident window (counts carries a view
key plus the exception class, the widget carries a guild, and neither carries
a request ID; Kit-served stats lines likewise omit it). Absent warnings do
not prove healthy counts, stats or widgets: each family has silent paths that
hide content without logging (see the rows). None of the six pages; the
paging side lives in the [alert runbook](runbook-alerts.md).

| Message | Trigger | User impact | Severity | First read-only check | Fields carried | Escalation boundary |
| --- | --- | --- | --- | --- | --- | --- |
| `Counts read unavailable` | One bot-owned `web_v1` view read threw or passed the 2 s deadline (`cachedRead` catch in `src/counts.ts`). Live counts and ranks degrade independently. | Hidden numerals on home (`src/screens/home.tsx`): no `member-count` block while `memberCount` is null, and static fallback rank labels while `ranks` is empty. The page is still 200. | No page. | Search logs for the line and its `key` plus `exception`; then check the configured bot source (explicit `BOT_DATABASE_URL`, else the `BOT_DB` Hyperdrive binding serving read-only `web_v1` views, `src/db/connection.ts`; see [config](config.md)). Never the web `DB` (it holds no `web_v1` views), never web migrations, never alternate credentials. | `key` (`counts.live` or `counts.ranks`) plus `exception` (the rejection class name; never the driver message or URL, which can carry credentials) | One window that recovers on retry needs nothing. Counts hidden across windows point at bot-source health: route to the authorized operator. A quiet window with hidden counts is cached degradation (unavailable results cached 60 s), no bot source (fallback with no warning), or a stale snapshot: a readable `web_v1.live_counts` row whose `counts_updated_at` is 10 min old or more (or future-dated past the same absolute bound) hides numerals with no warning and caches that outcome. With a readable bot source, check `counts_updated_at` freshness first (collector stall) before treating it as bot-source ill health. |
| `Home events unavailable; serving the fallback.` | The homepage merged read threw or passed the 1 s deadline (`warnHomeFallback` in `src/events/reads.ts`). | The teaser reads "Game nights are unavailable right now." (`data-state="unavailable"`, `src/screens/home.tsx`) instead of "Nothing scheduled yet." The page is still 200. | No page. | Join by the warning's validated `request_id` to the matching `http.request` line ([Find a request](#find-a-request)): 200 with `unavailable` is degradation, not an outage. Only join on the actual ID: malformed caller input is dropped to `undefined`. | Validated `request_id` plus `exception` (`HomeEventsDeadline` on deadline, otherwise `ReadFailure`); never driver text, SQL or identities | `HomeEventsDeadline` points at the canonical/database side of the merged read (canonical rows, past zones, persisted IDs, connection setup): the Discord read is bounded separately at 700 ms (`HOME_DISCORD_TIMEOUT_MS`) and degrades to silent `discordFailed`, so Discord slowness alone cannot trip the 1 s deadline (background: [Discord calendar snapshots](https://github.com/TogetherWeOwn/two-web-next/blob/f5b3e6b5ba08f198aa407f188fb3e36225c27b36/docs/discord-snapshots.md)). Sustained `ReadFailure` with canonical errors points at database health: route to the authorized operator. An `unavailable` teaser with no warning has two silent paths: a null database handle returns unavailable without logging, and an empty canonical list plus a failed or timed-out Discord read (`discordFailed`) returns unavailable without calling `warnHomeFallback`. |
| `Home featured unavailable; serving the fallback.` | The homepage featured read threw or passed the 500 ms deadline (`withPublishedFeaturedRead` in `src/featured.ts`, warned in `cachedFeatured` in `src/home-cache.ts`, which threads the caller's validated `request_id`). The legacy visible path (`listVisibleFeatured`) swallows read failures by default; the saturated-cache fallback propagates them to this warning. | No featured block on home (`src/screens/home.tsx`): a failed read serves the same empty list as a genuinely empty table. The page is still 200. | No page. | Join by the warning's validated `request_id` to the matching `http.request` line ([Find a request](#find-a-request)): 200 with no featured block is degradation, not an outage. Only join on the actual ID: malformed caller input is dropped to `undefined`. | Validated `request_id` plus `exception` (constant `ReadFailure`, covering both throws and the deadline); never driver text, SQL or identities | Sustained `ReadFailure` with database errors points at database health: route to the authorized operator. A missing featured block with no warning is a null database handle, a genuinely empty table (both silent by design), or a legacy-path read. |
| `discord widget unavailable; rendering the join fallback` | The `/join` widget probe got a non-2xx (other than 429) or threw, while the previous posture was available (`wasAvailable` gate in `src/discord-widget.ts`). Cold isolates start optimistic, so the first failing probe warns; a sustained outage warns once. | The static fallback ("Live server preview is unavailable — the join button above still works.", `src/screens/join.tsx`): no presence snapshot, no preview loader. Join still works. | No page. | Search logs by `guild_id` over the incident window; confirm the probe target in `src/discord-widget.ts` (public `widget.json` for that guild: no member data, no cookies). | `guild_id` plus `status` (non-2xx site) or `exception` (class name, throw site); never a URL, body, token or member field | One transition during a Discord incident needs nothing. A fallback that persists across windows points at the widget switch or guild config (`DISCORD_GUILD_ID`, see [config](config.md)): route to the authorized operator. A 429 never warns: it carries no new information, so the probe keeps the previous verdict and snapshot (see below). |
| `Member voice seeding unavailable; keeping other stats.` | The Kit profile could not read `web_v1.member_voice_seeding` within its shared stats budget. | Seeding metrics are omitted. Other available stats remain visible. | No page. | Check the Bot reader and v1.2 view if the warning persists. | Exception class and abort state. An absent season row produces no warning. |
| `Member stats unavailable; showing the unavailable state.` / `Member milestones unavailable; keeping membership facts.` | A profile stats read threw or passed the 500 ms budget: the wrapper (`memberStatsWithBudget`) aborts and the `web_v1` view read (`readMemberStats`) in `src/profiles/stats.ts` settles its timeout outcome. A membership failure warns the stats line; a milestones-only failure warns the milestones line and keeps the membership facts. | The profile page renders an explicit unavailable state with a retry link (`src/profiles/pages.tsx` and the Kit twin), never a silent hide and never invented facts. Only a genuinely absent member row or an unconfigured source hides the block (`stats` null). The page is still 200. | No page. | Join Hono-served lines by the warning's validated `request_id` to the matching `http.request` line ([Find a request](#find-a-request)); read Kit-served lines by incident window. Then check the same configured bot `web_v1` source as counts ([config](config.md)). Never web migrations or alternate credentials. | Both lines carry `exception` (the rejection class name; never the driver message, which can carry a connection string or member data) and `aborted` (`true` when the 500 ms budget had already fired, `false` for a live failure); Hono-served lines also carry `request_id` when the caller's ID validates (Kit-served lines omit it) | Occasional `aborted:true` warnings under load are budget trips, not proof of a broken view: when the 500 ms budget expires the wrapper aborts the in-flight `web_v1` query, and the aborted read warns as it settles its partial or unavailable outcome. An `aborted:false` warning with a driver class points at the view or connection instead. Unavailable stats across windows point at bot-source health: route to the authorized operator. Only a missing database/source (no bot URL, null handle) or an absent member row resolves to null silently, so a quiet window with hidden stats proves nothing only in those cases. |

`Featured read reached the row cap.` is a separate counts-only diagnostic:
`limit: 100`, `returned: 100`. Each featured SELECT admits the existing text
maxima in SQL and probes at most 101 rows in position/id order; only the first
100 are returned. Oversized stored rows are skipped whole before transfer.
Already-ended inventory is excluded before the published-base cap. A saturated
base bypasses the cache and uses the bounded live-window read, so future or
newly ended windows cannot crowd out currently visible siblings behind the TTL.
No text, URL, identity or SQL is logged. Repeated cap warnings call for an
authorized moderator to review published inventory, not a raised cap.

A 429 from the widget probe is not a verdict change: the probe keeps the
previous availability and snapshot and logs nothing, because a rate limit
says nothing new about whether the widget is up. Expect quiet windows that
still serve a stale snapshot during 429 episodes, and a single warning only
when a later probe confirms the widget down (non-2xx) or the fetch throws.

## Privacy and boundaries

Request logs allowlist only `event`, `request_id`, `method`, `route`, `status`,
`duration_ms`, `colo`, `error_class`, `build_sha` and `release`. The last two
are the parsed 40-hex deploy commit or `null` — never the raw version tag.
They never include headers, cookies, tokens, bodies,
query strings, IPs, resolved URL paths or Discord IDs. Error alerts include the
exception class, not its message or stack (which may contain SQL bindings or
personal data). Queue failure lines carry the class for an unexpected throw, or a
fixed or sanitized reason for a handled failure, including the sync-attempt
settlement line (`sync attempt settlement failed` in `src/jobs/consumer.ts`),
which logs the bounded exception class only, never the raw settlement error
message (which may carry SQL or connection secrets); see
[the alert runbook](runbook-alerts.md). Do not add those values when
investigating an incident.

Warning lines follow the same boundary. `roster upsert failed` and
`prior session sweep failed` (`src/http/login-session.ts`) and `guild auto-join failed`
(`src/auth/routes.ts`) carry `request_id` and, where there is one, the exception
class; they never carry a member's Discord ID. `discord sign-in failed`
(`src/auth/routes.ts`) carries the exception class, kind/status and the
validated `request_id`, and `guild auto-join failed` adds only the configured
`guild_id`, never a member identity (see
[Discord sign-in and guild auto-join warnings](#discord-sign-in-and-guild-auto-join-warnings)).
The
[moderator-recompute, trust-host and session-fallback warnings](#moderator-recompute-trust-host-and-session-fallback-warnings)
carry no member identity either: the recompute lines carry `guild_id` (and
`status` on the non-OK branch) but never the member user ID, the trust-host
line carries no fields, and the session-fallback line carries only the fixed
`SessionReadFailure` diagnostic. The join journey lines carry
no member identity either: the prune line carries the exception class (never the message), the attempt line
carries the exception class, `outcome` and validated `request_id`, and the token-exchange line carries
the exception class, kind/status, sanitized `source`, `outcome` and validated `request_id` (see
[Join journey warnings](#join-journey-warnings)). The login-start store warnings (`src/auth/routes.ts`)
and the logout revocation error (`src/auth/sign-out.ts`) carry the exception class and the validated `request_id`
only — never a token, cookie, message, or member identity (see
[Login-start store failures and logout revocation](#login-start-store-failures-and-logout-revocation)).
`csp.report.violation`
(`src/csp-reports.ts`) keeps each reported URI's origin and path shape, but a
17-20 digit run in a path segment (a Discord ID in `/members/:user`) is logged
as `:id` (`src/csp-report-uri.ts`). `test/console-user-key-guard.test.ts` fails
the suite if any `console.*` call under `src/` logs a `user` or `userId` key.

This is the application-log contract, not a claim that all platform telemetry
is sanitized. Cloudflare invocation records may independently include the
request URL, and existing specialist audit/warning records have their own
contracts. Worker static assets served directly by Cloudflare, and edge errors
that never dispatch to Hono, do not pass through this middleware.

`wrangler.jsonc` already enables observability. Sampling and account retention
can prevent a historic match: check the deployed configuration and time window
before concluding the request did not occur. `duration_ms` includes downstream
middleware and handler work, not queue execution or streamed-body completion.
No Logpush or external shipping is configured by this change.

## Discord guild-id configuration refusal

`Discord guild id configuration invalid.` is the exact fixed `console.warn`
message when the default cached source refuses `DISCORD_GUILD_ID`
(`src/events/discord-transients-cached.ts:51-59`). Admission requires 1–20 ASCII
digits as configured, with no trimming, coercion or decoding
(`src/events/discord-transients-live.ts:91-111`). The warning has no fields and
never echoes the refused value.

Refusal happens before the snapshot key/claim path and sends zero Discord
requests. Discord events are unavailable: the source returns an empty Discord
list with `lastReadFailed()` true, while canonical events remain available in
the calendar and home teaser (`test/discord-guild-admission-degrade.test.ts:101-175`).
This source does not emit a `Discord snapshot outcome` line. Check the configured
[`DISCORD_GUILD_ID`](config.md), rather than treating the warning as a Discord
or snapshot-store outage.

## Live Discord scheduled-events read failure

`Discord scheduled-events read failed.` is the exact fixed `console.warn`
message for one failed live read of the guild's scheduled events
(`src/events/discord-transients-live.ts:76-81`, `ReadFailure` at
`src/events/discord-transients-types.ts:29-34`). One line per failed
`upcoming()` call; a successful read stays quiet. The cached source turns a
failed live read into a retry hold and keeps serving the last usable snapshot
while one exists, so this line alone is not an outage. Read it together with
the [Discord snapshot outcome](#discord-snapshot-outcome) line for the same
window.

| Message | Trigger (`reason`) | Member impact | Severity | First read-only check | Escalation boundary | Fields carried |
| --- | --- | --- | --- | --- | --- | --- |
| `Discord scheduled-events read failed.` | One of `deadline` (the 1,000 ms headers-and-body budget elapsed), `status` (non-2xx; the body is cancelled unread), `aborted` (the read observed an already-aborted controller; a timeout winning the read race logs `deadline`, including stalled headers or bodies), `no_body` (a 2xx without a body), `invalid_payload` (a non-list, over-row-count, or over-byte payload), or `exception` (a fetch/parse throw classified by class name, including unparseable JSON as `SyntaxError`). | Stale cached transients served while a usable snapshot exists (`held`/`stale` on the snapshot line); an honest error state (`cold`, nothing served) only when nothing usable is left. Canonical events stay available. Not an outage. | Warn only. No page and no new alert: a throttled or slow Discord episode is expected to log a burst of these while the snapshot line stays on `held`. | Filter Workers Logs message/text with the exact line over the incident window (see [Find a request](#find-a-request)), tally the `"reason":"..."` substrings, and compare against the [Discord snapshot outcome](#discord-snapshot-outcome) mix for the same window: a `status`/429 burst with `held` snapshots is throttling, while `cold` growth or any `error` line points past Discord. `jq -c '.logs[]? \| select(any(.message[]?; . == "Discord scheduled-events read failed.")) \| .message[]? \| select(type == "object")' tail.json \| grep -o '"reason":"[a-z_]*"' \| sort \| uniq -c` | Discord-side: `status` with 401/403 (token or guild access), 429 (throttling), or 5xx (Discord outage) — check Discord health and the configured guild/token via the authorized Operator, not code. App-side: `deadline`, `aborted`, `no_body`, `invalid_payload`, or `exception` sustained outside a Discord episode, or a matching snapshot `error`/`completionFailed: true` line — triage the app, store, or config. | `reason` (always), `status` (`status` only), `retryAfter` (429 with a usable header only), `exception` (`exception` only, class name), `elapsedMs` (always). Never a message, URL, header, body, token, or member identity. |

`retryAfter` is bounded admitted backoff, not the raw header: the shared
`parseRetryAfterSeconds` parser (`src/jobs/retry-delay.ts`) accepts trimmed
digits with an optional fraction only, rounds fractions up, keeps 1 to 86,400
seconds, and omits the field when the header is absent, empty, or unusable —
so a 429 line without `retryAfter` means "no usable backoff", not "no
throttle". Only a 429 carries it; every other `status` omits it. `exception`
is the throw's fixed class name (`TypeError`, `SyntaxError`, `Error`, or the
`typeof` fallback), never its message, which can echo the bot token or wire
detail. The error body is deliberately never read: a stalled body must not
hold the page past the deadline.

## Rules last-updated stamp warning

`Invalid community.rules_last_updated — hiding /rules stamp` is the exact fixed
`console.warn` message when `rulesLastUpdated`
(`src/rules-last-updated.ts:19-22`) refuses the configured value. Two triggers
share the one line: a non-empty value that fails the strict `YYYY-MM-DD` shape
(for example `someday`, `2026-9-01`, `2026/09/01`), or a well-shaped but
impossible calendar date (month `00` or `13` and up, day `00` or past the
month's length, `February 29` on a non-leap year under Gregorian century
rules). An empty or whitespace-only value hides the stamp silently with no
warning.

| Message | Meaning | Severity | First read-only check | Fields carried |
| --- | --- | --- | --- | --- |
| `Invalid community.rules_last_updated — hiding /rules stamp` | The configured stamp value was refused, so `/rules` and `/rules.md` render without the "Last updated" stamp. The page itself stays healthy: it still answers 200 with its normal cache headers and no session, cookie or database read. | No page: a hidden stamp is a content gap, never an outage. | Read the [`RULES_LAST_UPDATED`](config.md) value in the deployed config and validate it against the parser in `src/rules-last-updated.ts`: strict `YYYY-MM-DD` shape plus a real-calendar date (month lengths, Gregorian leap years). Find sightings with the message **contains** filter from [Find a request](#find-a-request). | None (message only): the line carries no fields and never echoes the refused value, so correlate by deploy/config-change time. |

Escalation boundary: a content/config correction — set a valid `YYYY-MM-DD`
date. No parser, validation, stamp-rendering, or config-schema change.

## Discord snapshot outcome

The calendar's Discord snapshot source (`src/events/discord-transients-cached.ts`)
emits one bounded `Discord snapshot outcome` diagnostic per request through the
shared snapshot path. The staging events incident, where Discord 429s made the
events page show an error state instead of events, was diagnosed by tallying
these lines. Background: [Discord calendar snapshots](https://github.com/TogetherWeOwn/two-web-next/blob/f5b3e6b5ba08f198aa407f188fb3e36225c27b36/docs/discord-snapshots.md).

| Field | Present | Meaning |
| --- | --- | --- |
| `outcome` | always | One of the outcomes below. The code can emit exactly these outcomes: `cold`, `held`, `fresh`, `stale`, `error`. |
| `completionFailed` | `console.info` line only | `true` when publishing the refresh result to the store threw. The request served live rows or a usable snapshot when one was available; otherwise the outcome is `cold` and nothing was served. |
| `code` | only for allowlisted SQLSTATEs | The store driver's SQLSTATE when `completionFailed` is true or the line is `error`. |

### What each outcome means

| Outcome | Meaning |
| --- | --- |
| `cold` | No usable snapshot: nothing served, and the page shows the error state on an otherwise-empty page. The successful first refresh logs `fresh`, not `cold`: `cold` is for requests that arrive while that first refresh still holds the lease, a refresh that failed with nothing usable left (for example an empty store during a Discord 429 episode), a snapshot older than 600 seconds, or a completion failure with neither live rows nor a usable snapshot. |
| `held` | A usable snapshot was served while a retry hold is active. That covers requests that skipped Discord because another request set the hold, and the request that just set the hold itself after its own Discord read failed. Expect during Discord 429 or slow episodes. |
| `fresh` | Served a usable snapshot completed less than 60 seconds ago. That includes a snapshot this request just refreshed: the lease winner calls Discord, completes, then logs `fresh`. Other requests served from a fresh snapshot skip Discord. |
| `stale` | Served data while the snapshot is 60 to 600 seconds old and another request holds the refresh lease, or after publishing the refresh result threw (`completionFailed: true`, which can serve even live rows because the outcome is derived from the pre-claim view). A failed refresh itself logs `held` (or `cold` when nothing usable is left), never `stale`. |
| `error` | The snapshot store read (claim) failed, the stored payload was corrupt and failed to decode, or the snapshot key config was invalid (an `APP_URL` with a path, query or credentials). Logged at warn level with no live Discord fallback. Points at the store or the config, not at Discord. A store completion failure is not `error`: it stays on the info line with `completionFailed: true`. |

A healthy mix is mostly `fresh`, with `stale` around the 60-second refresh
boundary and brief `held` stretches while Discord throttles or slows.
`completionFailed: true` is rare and usually still serves data (a `cold` line with `completionFailed: true` served nothing). An unhealthy mix is a
`cold` spike (the page error state from the staging incident), `held`/`stale`
that age into `cold`, or any sustained `error` lines.

Only these SQLSTATE codes can appear as `code`: `42501`, `42P01`, `55P03`, `57014`.
Any other driver code is dropped before logging.

The line never carries the snapshot key, the display payload, the driver's
error message (it can echo credentials), the Discord bot token, or member
identity. The `code` is a fixed allowlisted class, not a message.

### Tally in Workers telemetry

1. Open **Cloudflare dashboard → Workers & Pages → two-web-next → Observability**.
   Choose a time window around the report and the correct deployed Worker.
2. Use the message/text **contains** filter with `Discord snapshot outcome`.
   These console records are serialized JSON strings; do not assume an indexed
   `outcome` field.
3. Tally the `"outcome":"cold"`, `"outcome":"held"`, `"outcome":"fresh"`,
   `"outcome":"stale"` and `"outcome":"error"` substrings across the window,
   and note any `"completionFailed":true` or `"code":"..."` values. Compare the
   mix against the healthy and unhealthy shapes above.

## Live source observation clock warnings

These warnings require a bound live guild hub with signed snapshot pulls
enabled. Currently only the installed CI fixture binds the hub. Treat silence
before activation as an unavailable diagnostic. [Live configuration](config.md)

In Workers Logs, `live.snapshot.observation_too_old` counts otherwise valid
observations at least 30 seconds old and `live.snapshot.observation_too_far_ahead`
counts those more than two seconds ahead of the Worker clock. Each warning
carries `{ count: 1 }`. Each reason has an independent per-isolate budget. Its
`.shed` warning carries `{ dropped }`, the number suppressed since the prior
shed warning or isolate start. That count can span incident windows, and some
drops may still be pending. Use shed warnings as a signal of suppression.

These fields contain counts only. Check producer clock synchronization and
snapshot freshness using the existing operator access.

## CSP sink shed signal

`POST /csp-reports` (`src/csp-reports.ts`) owns one in-memory token bucket
per isolate (20 warnings, one token per 3 seconds, shared by violation,
oversize, malformed and sink-failure warnings). Its policy is implemented in
`src/log-budget.ts`, but its state is independent of human and shield refusal
budgets. When the bucket is spent, drops emit a bounded shed signal instead of
going silent, so operators can tell a shedding sink from a quiet one under flood.

| Message | Meaning | Severity | First read-only check | Fields carried |
| --- | --- | --- | --- | --- |
| `csp.report.shed` | Log-budget drops were shed: at most one line per 3-second refill window per isolate, counting drops since the previous shed emit. | Warns only: every report still answers 204 `no-store`, session-free and DB-free. | Filter logs for the line and compare against `http.request` volume on `/csp-reports` for the same window; an isolated sighting is a burst, a sustained one is a flood or a misbehaving reporter. | `dropped` (positive integer count, never request content) |

The signal carries no URI, directive, sample, header, cookie or identity: only
the fixed `dropped` count. Sampled-out (`CSP_REPORT_SAMPLE_RATE`) and empty
reports never touch the budget and never shed. Non-empty malformed reports
follow the same sampling and budget as violations.

## Refused-write and invite-config warnings

Malformed write bodies and a broken invite config warn rate-limited instead
of staying silent or spamming. Each leg has its own per-isolate token bucket
(burst of 20, one refill per 3 seconds, via `createRateLimitedWarn` in
`src/log-budget.ts`, the same shape as the CSP sink above): at most 20 warns,
then one `*.shed` line per window counting drops since the previous shed
emit. A warning drought during a burst means the budget was spent — it does
not prove the refusals stopped. Buckets are per isolate, so counts differ
across isolates; correlate by time window and `request_id`, never by assuming
one global count.

Only malformed bodies fire. Valid writes, well-formed-but-invalid 422s (user
errors, not malformed bodies) and 415s (admission refusal before the body is
read) stay silent and spend nothing. Every field is scalar-or-null: the
refused content-type plus the exception class only, never body bytes, tokens,
cookies, secrets, the configured invite value, or member data.

| Message | Meaning | Severity | First read-only check | Fields carried |
| --- | --- | --- | --- | --- |
| `profile.write.malformed_body` | A profile save body failed to parse or arrived as well-formed non-object JSON (`src/profiles/routes-writes.tsx`): the 400 body-parse catch plus the non-object refusal. | Warn only: the exact 400 `bad_request` shape is unchanged and nothing is saved. | Filter logs for the line and join by `request_id` to the matching `http.request` 400 on `PATCH /members/:user`; then compare against `http.request` 400 volume on that route for the same window. A lone row is a broken client; a burst with a matching 400 spike points at a body-spraying prober. | `exception` (parse-failure class, usually `SyntaxError`; `TypeError` for well-formed non-object JSON), `content_type` (the refused bare media type), validated `request_id` (omitted on a bare mount with no log correlation id) |
| `profile.write.shed` | Profile-leg log-budget drops were shed: at most one line per 3-second window per isolate. | Warn only: every refusal still answers its exact 400. | Same `http.request` 400 comparison as the row above; a shed with flat warns means the burst spent the budget. | `dropped` (positive integer count, never request content) |
| `event.write.malformed_body` | A moderator event write carried a malformed JSON or form body (`eventBody` in `src/events/routes-writes.ts`): the 422 "Send a JSON object." / "Send a valid form body." refusals. | Warn only: the exact 422 shapes are unchanged and nothing is written, audited, or re-synced. | Filter logs for the line and join by `request_id` to the matching `http.request` 422 on `POST /events` or `PATCH /events/:key`; then compare against `http.request` 422 volume on those routes. A lone row is a broken client; a burst points at a prober. Well-formed validation 422s never appear here. | `exception` (parse-failure class for malformed bytes, `TypeError` for well-formed non-object JSON), `content_type` (the refused bare media type), validated `request_id` (omitted on a bare mount) |
| `event.write.shed` | Event-leg log-budget drops were shed: at most one line per 3-second window per isolate. | Warn only: every refusal still answers its exact 422. | Same `http.request` 422 comparison as the row above. | `dropped` (positive integer count, never request content) |
| `invite.config.unusable` | The configured invite URL is not an `https` `discord.gg` or `discord.com/invite` link (`inviteDestination` in `src/invite.ts`). Served from every caller that resolves the invite (the `/discord` front door, the join recovery page, error pages); only `/discord` additionally pages (see below). | Degrades: visitors get the hardcoded fallback invite, which may be a rotation old. | Read the `DISCORD_INVITE_URL` variable in the deployed Worker config and compare it with the validator in `src/invite.ts`. A burst right after a deploy points at a bad config push, not at member behavior. | `exception` (fixed `InviteConfigError`, never the configured value) |
| `invite.config.shed` | Invite-leg log-budget drops were shed: at most one line per 3-second window per isolate. | Warn only: every request still serves the fallback. | Same config read as the row above; a shed with flat warns means the burst spent the budget. | `dropped` (positive integer count, never request content) |

A broken invite config also fires one `error.alert` per five minutes from
`GET /discord` (`src/static-public.ts`, fingerprint
`InviteConfigError@/discord`, via a dedicated `AlertRateLimit`), so a bad
deploy pages instead of flooding: see
[`error.alert`](runbook-alerts.md#source-lines). The warn above stays
rate-limited on every caller; the page comes only from `/discord`, and a
usable config stays silent on both lines. Triage a page by reading the
deployed invite setting first (same check as the `invite.config.unusable`
row), then joining the alert's `request_id` to its `http.request` 302 per
[Find a request](#find-a-request).

## Local regression check

```sh
# Focused request/correlation tests use fixtures only.
env -u DATABASE_URL -u AUDIT_IMPORT_TEST_DATABASE_URL \
  -u LEGACY_DATABASE_URL -u BOT_DATABASE_URL \
  npx vitest run test/request-log.test.ts test/request-correlation.test.ts test/alerts.test.ts
# First create a fresh run-owned database following README's database setup; replace the suffix.
export TEST_DB=two_web_next_tog1234567890123456
export DATABASE_URL="postgres://agent_test@agent-testdb:5432/${TEST_DB}"
export AUDIT_IMPORT_TEST_DATABASE_URL="$DATABASE_URL"
unset LEGACY_DATABASE_URL
export PGPASSWORD=
export W1_AGENT_TESTDB=0
npm run db:migrate
npm run db:check
env -u BOT_DATABASE_URL make check
```

Never point tests or probes at staging or production databases.

Sources:
- [Hono middleware execution/error handling](https://hono.dev/docs/guides/middleware#execution-order)
- [Hono registered route helpers](https://hono.dev/docs/helpers/route#matchedroutes)
- [Workers Logs dashboard, structured logs and sampling](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)
