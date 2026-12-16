# Human-route throttle client keys

`src/throttle.ts` builds each human-route throttle bucket from its route name
and a normalized client address. Budgets, the Postgres admission transaction,
the 60-second window, and the shared 429 response do not change.

## Address selection

The address is the trimmed `CF-Connecting-IP` when it is non-empty, otherwise
the first non-empty trimmed `X-Forwarded-For` hop, otherwise `anon`. Empty or
whitespace-only `CF-Connecting-IP` falls through to `X-Forwarded-For`; empty
hops are skipped, so an empty first hop never collapses clients into a shared
empty-suffix bucket. Only a request with no usable identity in either header
lands in the existing documented `anon` fallback bucket, exactly like a
headerless request. Cloudflare supplies `CF-Connecting-IP` on edge requests;
the other cases support off-edge tests and local runs. This change does not
make other forwarded headers trusted or change their precedence.

## Normalization

- Native IPv4 keeps its existing address key, with no subnet aggregation.
- IPv4-mapped IPv6 uses the native IPv4 key: `::ffff:192.0.2.1` and
  `::ffff:c000:201` both share the budget for `192.0.2.1`.
- Other valid IPv6 addresses share the first 64 bits. For example,
  `2001:db8:abcd:1234::1` and `2001:db8:abcd:1234:ffff:eeee:dddd:cccc`
  both use `2001:db8:abcd:1234::/64`, but `2001:db8:abcd:1235::1` does not.
- Uppercase hex, leading zeros, compressed groups and embedded IPv4 spellings
  produce the same key for the same prefix. The runtime's
  [URL IPv6 parser](https://url.spec.whatwg.org/#concept-ipv6-parser)
  validates addresses before the canonical pieces are expanded.
- Missing or wholly empty addresses share the documented `anon` fallback, never
  an empty-suffix bucket. Malformed off-edge values retain their existing key;
  a parse failure never skips the throttle store.
- The normalized client segment is capped at 64 characters
  (`MAX_CLIENT_KEY_SEGMENT` in [`src/throttle.ts`](../src/throttle.ts)),
  applied before any store call. The longest valid IP text form is 45
  characters, so the cap never truncates a valid address; only over-bound
  malformed or hostile values are truncated, deterministically, with values
  differing inside the bound keeping distinct buckets. No header bytes are
  logged.

This limits address rotation within one /64. It does not prevent clients with
multiple /64 allocations from consuming multiple budgets. Devices sharing a
/64 now intentionally share a route budget, just as clients behind one IPv4
NAT already share theirs. IPv4-compatible or translation addresses other than
IPv4-mapped IPv6 remain under the IPv6 /64 policy.

## Admission window and per-route budgets

Every bucket shares one fixed-window admission: count the rows for the exact
bucket stamped in the last 60 seconds; at or over budget refuses with the
shared 429 response and a `Retry-After` of at least 1 second (the ceiling of
oldest-hit-plus-window minus now), otherwise the admission inserts one hit row
and lets the request through. The count-then-insert runs under a per-bucket
Postgres advisory lock so concurrent bursts cannot overshoot; the lock waits
at most `WEB_THROTTLE_LOCK_TIMEOUT_MS` (`SET LOCAL lock_timeout` in
[`chargeWebThrottle`](../src/http/throttle.ts)). Failure posture
differs by call site:

- Absent store allows: [`checkJoinThrottle`](../src/join/service.ts) returns
  `{ limited: false }` for a null store, so a missing database URL/binding
  with no injected test store lets the request through. This holds for both
  the generic middleware (via [`throttleStore`](../src/throttle.ts)) and the
  direct join helper (via [`joinStore`](../src/join/route-shared.ts)).
- Held-bucket lock contention refuses: a timed-out admission-lock wait (55P03)
  resolves inside [`checkJoinThrottle`](../src/join/service.ts) to
  `{ limited: true, retryAfter: 1 }` with no hit charged — contention on a
  per-client bucket is that same client's burst, so the busy pass answers the
  shared 429 rather than admitting free — and the busy pass still runs the
  best-effort expiry prune below. Any other store error still propagates
  (generic middleware allows, direct join keeps its outage envelope).
- Generic middleware catches count failures:
  [`throttleGuard`](../src/throttle.ts) catches any throw from store
  acquisition or the count/insert and allows — a missed count beats a 500 on
  that path.
- Direct join allows unclassified store failures, propagates outages:
  [`joinThrottleVerdict`](../src/join/route-shared.ts) (shared by the Fetch
  join start and the callback's `throttled` wrapper) awaits the configured store and
  [`checkJoinThrottle`](../src/join/service.ts) and allows on any throw
  except a classified transport/server outage (see
  [`isDatabaseUnavailable`](../src/db/errors.ts)), which it rethrows so the
  global handler renders the shared 503 envelope (see
  [`internalErrorHandler`](../src/error-responses.tsx), or
  [`unhandledEndpointError`](../src/error-responses.tsx) for Kit's join start). The outage matrix pins
  the classified case: `GET /join/discord` and `GET /join/callback` answer 503
  on a refused Postgres socket (see
  [`test/db-outage-matrix.test.ts`](../test/db-outage-matrix.test.ts)). Non-error
  oversized callbacks skip the throttle but run a read-only availability query
  before the expired-link recovery, preserving that classified-outage 503 with
  no count, lock, hit insertion or prune. Missing stores still allow recovery;
  unclassified query failures are ignored without logging their details.
- Profile write allows store failures:
  [`admitWrite`](../src/profiles/routes-admission.ts) catches any throw from
  the throttle check and allows, and a missing database URL allows without a
  store — a missed count beats a 500 on that path.
- RSVP propagates store failures:
  [`writeRsvp` and `withdrawRsvp`](../src/events/rsvp.ts) run the
  [`chargeThrottle`](../src/events/rsvp.ts) count/insert inside the write
  transaction with no catch: a timed-out lock wait resolves to the limited
  verdict with no hit charged, but any other store error aborts the write and
  propagates instead of allowing.
- Prune is best-effort: [`checkJoinThrottle`](../src/join/service.ts) logs a
  one-line warning carrying the exception class (never the message, which can
  quote statement bindings) and swallows a throwing expiry DELETE, then
  returns the decided verdict, so a prune failure never flips a refusal into
  an admission on the generic path or a 500 on the direct join path.
- Allowance is admission only: passing the throttle does not guarantee the
  downstream handler succeeds — the journey store, bot call, or session mint
  can still refuse or fail.

RSVP writes use
[`chargeThrottle`](../src/events/rsvp.ts) with the same shape.

| Budget | Value | Constant | Buckets and routes |
| --- | --- | --- | --- |
| Auth | 10 / 60 s | `AUTH_THROTTLE_PER_MINUTE` in [`src/throttle.ts`](../src/throttle.ts) | `login-redirect` (`GET /auth/discord`) in [`src/auth/discord-login.ts`](../src/auth/discord-login.ts), `login-callback` (`GET /auth/discord/callback`), `qa-login` (`POST /auth/qa/:identity`) in [`src/auth/routes.ts`](../src/auth/routes.ts) and [`src/auth/qa-login.ts`](../src/auth/qa-login.ts), `login-recover` (`GET /auth/recover`, oversized `?next=` skips spend) in [`src/write-recovery.tsx`](../src/write-recovery.tsx), `alert-probe` in [`src/alert-probe.ts`](../src/alert-probe.ts) |
| Join | 10 / 60 s | `JOIN_THROTTLE_PER_MINUTE` with `JOIN_THROTTLE_BUCKET = "join"` in [`src/join/service.ts`](../src/join/service.ts) | `join:<clientKey>` shared by `GET /join/discord` and `GET /join/callback` in [`src/join/route-shared.ts`](../src/join/route-shared.ts) (`GET /join` lives in [`src/join/route-page.ts`](../src/join/route-page.ts)) |
| Write | 30 / 60 s | `WRITE_THROTTLE_PER_MINUTE` in [`src/throttle.ts`](../src/throttle.ts) | `logout` (`POST /logout` and `POST /logout/everywhere`) in [`src/auth/routes.ts`](../src/auth/routes.ts) and [`src/kit-sign-out.ts`](../src/kit-sign-out.ts) shares one budget across both routes and renderers. `event-write` on `POST /events`, `PATCH /events/:key` and `POST /events/:key/{publish,cancel,duplicate,rsvp-pause,rsvp-reopen}` in [`src/events/routes-writes.ts`](../src/events/routes-writes.ts). The default-off Kit event endpoints use the same bucket via [`src/events/kit-event-write-fetch.ts`](../src/events/kit-event-write-fetch.ts). `saved-games:<clientKey>` is shared by the save and remove forms on `POST /saved-games` in [`web/src/routes/saved-games/+server.ts`](../web/src/routes/saved-games/+server.ts), charged after the origin check and body cap; the copy intent spends the `account-games` budgets instead. |
| Admin write | 30 / 60 s | `WRITE_THROTTLE_PER_MINUTE` in [`src/throttle.ts`](../src/throttle.ts) | `admin-write:<clientKey>` shared by [`src/admin/routes.tsx`](../src/admin/routes.tsx) (`POST /admin/queue/failed/:id/redispatch`, `POST /admin/events`, `POST /admin/events/:key`, `POST /admin/events/:key/{publish,cancel,duplicate,rsvp-pause,rsvp-reopen}`, `POST /admin/featured`, `POST /admin/featured/:id`, `POST /admin/featured/:id/unpublish`, `POST /admin/featured/:id/delete`, `PATCH /admin/affiliate-programs/:store`), the Kit event create, update, publish, cancel, duplicate, RSVP pause and RSVP reopen submissions in [`src/admin/event-form.tsx`](../src/admin/event-form.tsx), the Kit featured create, update, delete and unpublish submissions in [`src/admin/featured-actions.ts`](../src/admin/featured-actions.ts), Kit affiliate admission in [`src/admin/kit-affiliate-programs.ts`](../src/admin/kit-affiliate-programs.ts), Kit game review decisions (`POST /admin/game-reviews/:id`) in [`src/admin/kit-game-reviews.ts`](../src/admin/kit-game-reviews.ts), the staging Kit redispatch endpoint in [`src/admin/kit-queue-redispatch.ts`](../src/admin/kit-queue-redispatch.ts), and the loopback-only Kit fixture's `POST /admin/reconciliation/:key` in [`src/admin/kit-reconciliation-write.ts`](../src/admin/kit-reconciliation-write.ts) |
| Profile write | 30 / 60 s | `PROFILE_WRITE_THROTTLE_PER_MINUTE` in [`src/profiles/routes-admission.ts`](../src/profiles/routes-admission.ts) | `profile-write:<viewerId>` per member on `PATCH /members/:user` and form-override `POST /members/:user` in [`src/profiles/routes-writes.tsx`](../src/profiles/routes-writes.tsx) via [`admitWrite`](../src/profiles/routes-admission.ts) |
| Steam login and profile sync | 10 / 60 s each | `AUTH_THROTTLE_PER_MINUTE` in [`src/throttle.ts`](../src/throttle.ts) | `steam-login:<clientKey>` for `GET /auth/steam/login` and `steam-sync:<clientKey>` for the profile form. |
| Steam member sync | 1 / 60 s | `steamManualSyncThrottle` in [`src/steam/sync.ts`](../src/steam/sync.ts) | `steam-sync-member:<discordId>` is shared by API and profile requests and survives consent changes. |
| Public event reads | 60 / 60 s | `PUBLIC_EVENT_READS_PER_MINUTE` in [`src/events/routes-shared.ts`](../src/events/routes-shared.ts) | `events-read:<clientKey>` across public event pages and feeds; see [`event-read-admission.md`](event-read-admission.md) |
| Shared public reads | 60 / 60 s | `PUBLIC_EVENT_READS_PER_MINUTE` via `checkPublicReadBudget` in [`src/events/routes-shared.ts`](../src/events/routes-shared.ts) | `events-read:<clientKey>`, shared by public event reads, `GET /api/public/*` (via `admitted` in [`src/public-data/routes.ts`](../src/public-data/routes.ts)) and `POST /mcp` (via [`src/mcp/routes.ts`](../src/mcp/routes.ts) under both owners) |
| RSVP write | 12 / 60 s | `RSVP_RATE_LIMIT` (`maxAttempts: 12`, `decaySeconds: 60`) in [`src/islands/contracts-rsvp-button.ts`](../src/islands/contracts-rsvp-button.ts) | `rsvp-write:<userId>` per member, shared by RSVP PUT and DELETE across events in [`src/events/rsvp.ts`](../src/events/rsvp.ts) |
| Staging voice self-move | 10 / 60 s | `AUTH_THROTTLE_PER_MINUTE` | `staging-voice-move:<clientKey>` in [`src/probes/staging-voice-move.ts`](../src/probes/staging-voice-move.ts) after the staging flag, origin and body cap |

The `qa-login` Auth budget is per runner IP and shared across every suite in
a run, including local runs: the whole sequential smoke presents a single
runner IP, and each `qaLogin` in
[`e2e/fixtures.ts`](../e2e/fixtures.ts) spends the same
`qa-login:<clientKey>` bucket, so the 11th login inside one 60-second window
is refused with the shared 429. The count lives in the `e2e/qa-login-budget`
static guard (`e2e/qa-login-budget.test.mjs`, shipped with the local-smoke
budget fix #665): it totals `qaLogin` call sites across the journey specs and
pins every login outside them — the DB-direct teardown sweep, which holds no
login call site at all, plus the parity step's one (pinned exactly; the
renewal session is DB-minted) and the auth-perf step's pair. The browser
suite and parity share one 60 s window. A 70 s workflow sleep clears it
before auth-perf. The guard checks the combined journey and parity total
and the separate auth-perf total. Merge journeys onto fewer logins when
either total would exceed the budget. Bounded retry handling for an
already-throttled staging login lives in
[`e2e/qa-login-retry.mjs`](../e2e/qa-login-retry.mjs); the local `qaLogin`
fails hard on the first 429. The public-reads budget has the same CI-sharing
shape — every suite in the `browser-smoke` job lands in `events-read:anon` —
but reads have no static call-site count, so the loopback workers raise the
budget instead: `e2e/wrangler.jsonc` and the generated Kit fixture
(`ci/kit-worker-dev.mjs`) set `E2E_PUBLIC_READ_BUDGET` to `600` while
production keeps 60 (see
[`event-read-admission.md`](event-read-admission.md)).

The `admin-write` budget is per client IP and shared across the routes in the
table, including featured unpublish and affiliate settings:
30 admitted writes per 60-second window total,
not per route. A burst on any one route — bulk event edits, featured saves,
or a retry loop — spends the same `admin-write:<clientKey>` bucket and can
429 the other admin writes from that IP. Moderators behind one IPv4 NAT share
it, like the `events-read` NAT sharing above. Staging and QA runs presenting
one runner IP must budget admin writes across suites, the same shape as the
`qa-login` count: the incident to avoid is one suite's admin burst locking
out another suite's admin writes inside the same window.

Generic and join buckets key on the client key above (`<name>:<clientKey>`);
RSVP and profile-write buckets key on the member id instead, so switching verb
or path cannot multiply the budget. The join bucket carries no minute segment:
the 60-second row window alone judges admission, so a burst straddling a
wall-clock minute still spends one budget. RSVP PUT
policy refusals (`not_found`, closed events) and DELETE `not_found` return
before the charge in
[`chargeThrottle`](../src/events/rsvp.ts) and spend nothing; other paths spend
before policy is judged — the generic middleware charges before the handler
runs, and profile-write 403s charge before the owner check in
[`admitWrite`](../src/profiles/routes-admission.ts). The QA seam is the
exception: its identity/token gate runs before the shared `qa-login` throttle (same
shape as `/__probe/alert` in [`src/alert-probe.ts`](../src/alert-probe.ts)),
so unauthenticated probes 404 without spending the shared `qa-login` bucket and
a probe flood can never lock out legitimate QA logins. Only gated QA logins
charge the bucket. Failed guesses are not free, though: both QA-token gates
draw on the per-client, per-isolate attempt budget in
[`src/qa.ts`](../src/qa.ts) (`QA_ATTEMPT_CAPACITY` attempts, refilling one
per second, the ops-token shape in
[`src/admin/ops-overrides.tsx`](../src/admin/ops-overrides.tsx)). A presented
token takes an attempt before the digest comparison and a match refunds it,
so only failures drain a client; an exhausted budget answers the same 404
before any comparison runs. It is DB-free and is not a `web_throttle_hits`
bucket, so it never appears in the bucket tables above.

## Prune and storage bound

There is no background job. Expired rows are deleted piggyback on throttle checks at
two call sites, both with a 5-minute bound:

- [`src/join/service.ts`](../src/join/service.ts) (`checkJoinThrottle`): after
  the admission verdict — admitted or refused — outside the per-bucket
  admission lock transaction, at most one 1,000-row oldest-first batch of
  `where at < now() - interval '5 minutes'` via
  `order by id limit 1000 for update skip locked`, so rows locked by unrelated
  transactions are skipped for a later pass. The cleanup stays outside the lock
  so it never prolongs it; refused requests prune the same age-only rows
  instead of letting expired rows accumulate until some request is admitted.
  [`pruneWebThrottle`](../src/http/throttle.ts) runs the batch. A throwing
  or stalled prune keeps the decided verdict.
- [`src/events/rsvp.ts`](../src/events/rsvp.ts) (`pruneThrottle`, called from
  `writeRsvp` and both `withdrawRsvp` paths): inside the same transaction,
  before the budget charge and the write, at most one 1,000-row batch of
  `where at < clock_timestamp() - interval '5 minutes'` via
  `order by id limit 1000 for update skip locked`, so rows locked by unrelated
  transactions are skipped for a later pass and the cleanup never stalls the
  write. It must run before any accept/charge decision, never between the
  debit and the write.

The admission window reads `clock_timestamp()` (the lock wait does not stretch
the window); the join-path prune uses `now()`. The table and its
`(bucket, at)` index are owned by the migrate workflow in
[`drizzle/1000_join-attempts-throttle.sql`](../drizzle/1000_join-attempts-throttle.sql),
with the Drizzle shape in
[`src/db/schema.ts`](../src/db/schema.ts). The request path performs no DDL
and the runtime role stays read/write-only (see
[`throttleStore`](../src/throttle.ts) and [`joinStore`](../src/join/route-shared.ts)).
[`migrateJoin`](../src/join/service.ts) is a fixture helper only: it replays
the same shape so disposable test schemas match migrated databases, and
production must not call it. The 5-minute retention is five times
the 60-second admission window, so live-window rows are never pruned early and
steady-state storage holds roughly five minutes of admitted hits.

## Rollout and verification

Old exact-IPv6 bucket rows are not transferred to the new prefix key; those
clients can receive one fresh budget at deployment. Old rows age out of the
60-second admission window naturally; no migration or data cleanup is required.
IPv4 rows retain their keys.

`test/throttle-client-key.test.ts` proves shared and distinct prefixes, mapped
IPv4 equivalence, unchanged IPv4 keys, fallback precedence and malformed values
through both middleware and in-handler guards, using an in-memory SQL double.
These tests do not claim a live Cloudflare IPv6 source-address probe. That
verification needs an authorized IPv6-capable client and a deployed revision;
client-supplied headers on a live request cannot stand in for distinct source
addresses.
