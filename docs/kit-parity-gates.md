# Kit journey, visual and performance parity gates

Card 9/43 of the SvelteKit migration. These gates prove every migrated Kit
route renders the Hono contract before it owns traffic. They flip with
`src/route-ownership.ts` `ROUTE_MANIFEST.enabled`, never with a hard-coded
renderer name: disabling an entry rolls the route back to Hono and the gates
expect Hono for the right reason. This table describes the default Kit Worker
manifest, not production deployment or the restrictive staging rollout manifest.

## Route inventory

| Route | Kit handler | Reads | Owner today |
| --- | --- | --- | --- |
| `GET /` | `web/src/routes/+page.svelte` (`csr=false`, shared `src/home-copy` + readers, no island) | member/list (`home`; viewer's own RSVPs only) | Kit (`enabled: true`; HEAD follows GET, POST stays with Hono) |
| `GET /events/past` | `web/src/routes/events/past/+page.svelte` (`csr=false`, shared `/islands/past-events.js`) | public | Kit (`enabled: true`) |
| `GET /events` | `web/src/routes/events/+server.ts` (server-only `CalendarScreen.svelte` in the shared document shell; no client entry, same `/islands/events-calendar.js`; `POST /events` and `/events.json` stay Hono) | public | Kit (`enabled: true`) |
| `GET /about` | `web/src/routes/about/+page.svelte` (`csr=false`, shared `ContentLeaf.svelte`, `src/about-content.ts`) | public | Kit (`enabled: true`) |
| `GET /privacy` | `web/src/routes/privacy/+page.svelte` (`csr=false`, shared `POLICY_MARKDOWN`/`POLICY_VERSION` source, no island) | public | Hono (`enabled: false`) |
| `GET /rules` | `web/src/routes/rules/+page.svelte` (`csr=false`, shared `ContentLeaf.svelte`, `src/rules-content.ts`) | public | Hono (`enabled: false`) |
| `GET /faq` | `web/src/routes/faq/+page.svelte` (`csr=false`, shared `ContentLeaf.svelte`, `src/faq-content.ts`) | public | Kit (`enabled: true`) |
| `GET /join` | `web/src/routes/join/+page.svelte` (`csr=false`, shared `/islands/join-widget.js`; `/join/discord` + `/join/callback` stay Hono) | public | Kit (`enabled: true`) |
| `GET /admin` | `web/src/routes/admin/+page.svelte` (`csr=false`, shared `AdminShell.svelte` chrome and `/islands/auth-status.js` tab-sync controller, `decideKitAdminGuard` layout guard, signed probe cookie appended by the hook only to successful moderator admin documents, bounded `dashboardJoinFunnel`/`topZeroResultSearches` widgets with a classified-outage 503 mapping) | dashboard/view (`admin.dashboard`, bridged moderator viewer) | Hono (`enabled: false`) |
| `GET /admin/featured` | `web/src/routes/admin/featured/+page.svelte` (`csr=false`, shared `AdminShell.svelte` chrome per-child title, `decideKitAdminGuard` layout guard, bounded shared `listFeatured` read with the Hono filter/sort/page shape and a classified-outage 503 mapping, publish/window status via the shared `featuredStatus()`, no page-specific island beyond the shared `/islands/auth-status.js` shell tab-sync controller; the new link targets the Kit `/admin/featured/new` page, the edit links target the Kit `/admin/featured/:id` page, and the guarded `/admin/featured-contents` legacy redirect follows Admin ownership) | featured_contents/list (`admin.featured.index`, bridged moderator viewer) | Hono (`enabled: false`) |
| `GET /admin/featured/new` | `web/src/routes/admin/featured/new/+page.svelte` (`csr=false`, shared `AdminShell.svelte` chrome per-child title, `decideKitAdminGuard` layout guard, private no-store, no database read, plain form for `POST /admin/featured` with the exact Hono field names and hint copy, the shared `/islands/auth-status.js` shell tab-sync controller plus the deferred dirty-draft/double-submit guard island (`data-event-editor` + `/islands/admin-event-editor.js`, progressive with `csr=false`); the create POST and the guarded `/admin/featured-contents/create` legacy redirect follow Admin ownership) | featured_contents/view (`admin.featured.create`, bridged moderator viewer) | Hono (`enabled: false`) |
| `GET /admin/featured/:id` | `web/src/routes/admin/featured/[id]/+page.svelte` (`csr=false`, shared `AdminShell.svelte` chrome per-child title, `decideKitAdminGuard` layout guard, private no-store, shared `getFeatured` read with the Hono canonical-ID admission and a classified-outage 503 mapping, form values in the exact Hono `featuredValues()` shape, preview status via the shared `featuredStatus()`, plain forms for `POST /admin/featured/:id` and `POST /admin/featured/:id/delete` with the existing field names and hint copy, the shared `/islands/auth-status.js` shell tab-sync controller plus the deferred dirty-draft/double-submit guard island (`data-event-editor` + `/islands/admin-event-editor.js`, progressive with `csr=false`) on the edit form, the delete action as a POST form (never a link); both form POSTs follow Admin ownership and use the shared edit and delete actions. The guarded `/admin/featured-contents/:id/edit` legacy redirect also follows Admin ownership) | featured_contents/view (`admin.featured.edit`, bridged moderator viewer) | Hono (`enabled: false`) |
| `GET /admin/activity-log` | `web/src/routes/admin/activity-log/+page.svelte` (`csr=false`, shared `AdminShell.svelte` chrome per-child title and `/islands/auth-status.js` tab-sync controller, `decideKitAdminGuard` layout guard, shared `listActivityLog` projection with bounded subject/causer filters and newest-first paging plus a one-row lookahead, shared `formatActivityCauser` legacy labeling, ISO `<time datetime>` instants, no `properties` selection or render; hook appends the signed probe cookie only to successful moderator admin documents) | activity_log/list (`admin.activity-log.index`, bridged moderator viewer; snowflake causers audited, legacy/null causers contribute no subject) | Hono (`enabled: false`) |
| `GET /admin/events` | `web/src/routes/admin/events/+page.svelte` (`csr=false`, shared `AdminShell.svelte` chrome per-child title, `decideKitAdminGuard` layout guard, shared bounded `listEvents` helper with a classified-outage 503 mapping, no page-specific island beyond the shared `/islands/auth-status.js` shell tab-sync controller; the Admin hook supplies the shared create controller for `POST /admin/events`) | events/list (`admin.events.index`, bridged moderator viewer; subject-free `events` + `going-counts` reads, like the Hono handler) | Kit under `KIT_ROUTE_ADMIN` and its origin rules. Hono handles the fallback. |
| `GET /admin/events/new` | `web/src/routes/admin/events/new/+page.svelte` (`csr=false`, shared `AdminShell.svelte` chrome per-child title, `decideKitAdminGuard` layout guard, empty `buildEventCreateView` with the Hono 422 values/errors shape, private no-store, shared `/islands/auth-status.js` shell tab-sync controller plus `/islands/admin-event-text-limits.js` + `/islands/admin-event-editor.js` progressive islands; `POST /admin/events` uses the shared create controller under Admin ownership, preserving draft-first creation, weekly recurrence (max 52), wall-time/timezone validation, the body cap, throttle, error aggregation, retained values and the 303) | events/view (`admin.events.create`, bridged moderator viewer; no store read on fresh GET, like the Hono handler) | Kit under `KIT_ROUTE_ADMIN` and its origin rules. Hono handles the fallback. |
| `GET /admin/events/create` | `web/src/routes/admin/events/create/+server.ts` (exact route ahead of `:key`; moderator admission in the admin dispatcher; private 301 to `/admin/events/new` with the query dropped, eligible GETs renew the session, HEAD is bodyless) | events/view (`admin.events.legacy-create`, bridged moderator viewer; no event lookup) | Kit for literal GET and HEAD under `KIT_ROUTE_ADMIN` and its origin rules. Hono handles the fallback. The literal POST follows the parameterized form controller. |
| `GET /admin/events/:key` | `web/src/routes/admin/events/[key]/+page.svelte` (`csr=false`, shared `AdminShell.svelte` chrome per-child title, `decideKitAdminGuard` layout guard, shared `getEvent` read with the Hono wall-value/status/series shape plus the Hono 422 values/errors shape, shared bounded `listRoster` page with the Hono search/facet/sort/paging copy and a classified-outage 503 mapping, private no-store, plain POST forms using the shared update controller for native and direct submissions, with baseline, retained draft, roster privacy and post-commit write-back parity, shared `/islands/auth-status.js` shell tab-sync controller plus `/islands/admin-event-text-limits.js` + `/islands/admin-event-editor.js` progressive islands, no removal affordance) | events/view (`admin.events.edit`, bridged moderator viewer; roster members audited, failed audit refuses the whole render) | Kit under `KIT_ROUTE_ADMIN` and its origin rules. Hono handles the fallback. |
| `GET /admin/events/:key/edit` | `web/src/routes/admin/events/[key]/edit/+server.ts` (guarded 301 to `/admin/events/:key`, drops the query, GET renews a current moderator session, HEAD is bodyless) | events/view (`admin.events.legacy-edit`, moderator viewer, no event lookup) | Kit for literal GET and HEAD under `KIT_ROUTE_ADMIN` and its origin rules. Hono handles encoded paths, trailing slashes, data requests and other methods. |
| `GET /admin/join-attempts` | `web/src/routes/admin/join-attempts/+page.svelte` (`csr=false` via the group layout, shared `listJoinAttempts`/`parseJoinAttemptsQuery`/`joinAttemptsUrl` reads with the retention window and exact Discord/request-id search, classified-outage 503 mapping, private no-store, no page-specific island beyond the shared `/islands/auth-status.js` shell tab-sync controller; the detail links target the Kit detail page below) | join_attempts/list (`admin.join-attempts.index`, bridged moderator viewer) | Kit (`enabled: true`) |
| `GET /admin/join-attempts/:id` | `web/src/routes/admin/join-attempts/[id]/+page.svelte` (`csr=false` via the group layout, shared `getJoinAttempt` retention-window lookup with the Hono canonical-ID admission, classified-outage 503 mapping, private no-store, no page-specific island beyond the shared `/islands/auth-status.js` shell tab-sync controller; same outcome/source/time/trace fields, em-dash fallbacks and back navigation as the Hono detail, no raw provider/token payload) | join_attempts/view (`admin.join-attempts.show`, bridged moderator viewer) | Kit (`enabled: true`) |
| `GET /auth/recover` | `web/src/routes/auth/recover/+page.svelte` (`csr=false`, shared `#lib/Recovery.svelte` over the `RecoveryModel` shape). Both owners use the same guard order and intended-cookie signer. Kit calls the controller before resolving the document. Data URLs fall through to Hono without running recovery admission. | public | Kit (`enabled: true`) |
| `GET /profile` | `web/src/routes/profile/+page.svelte` (`csr=false`, one shared `web/src/lib/ProfileView.svelte`, member record + optional stats) | member (`profile`/`view`/`profile`) | Hono (`enabled: false`) |
| `GET /members/:user` | `web/src/routes/members/[user]/+page.svelte` (same shared view; retired `/members` directory has no route) | member (`profile`/`view`/`profiles.show`) | Hono (`enabled: false`) |
| `GET /hotzones` | `web/src/routes/hotzones/+page.svelte` (`csr=false`, thin binding over `loadHotzonesIndexData` in `src/kit-hotzones.ts`, shared `renderHotzoneGrid`; season grammar 400s before any read, outage 503, anonymous board-view log, same `public, max-age=300` as the Hono handler) | public | Kit (`enabled: true`) |
| `GET /hotzones/joins` | `web/src/routes/hotzones/[signal]/+page.svelte` (`csr=false`, thin binding over `loadHotzoneSignalData` in `src/kit-hotzones.ts`, shared `renderHotzoneGrid`; locked joins/voice/games vocabulary with unknown segments 404, live joins aggregate, same 400/503/log/cache shape as the Hono handler) | public | Kit (`enabled: true`) |
| `GET /hotzones/voice` | `web/src/routes/hotzones/[signal]/+page.svelte` (same binding; serves the estimated prior grid, never a live aggregate) | public | Kit (`enabled: true`) |
| `GET /hotzones/games` | `web/src/routes/hotzones/[signal]/+page.svelte` (same binding; serves the estimated prior grid, never a live aggregate) | public | Kit (`enabled: true`) |
| `GET /e/:key` | `web/src/routes/e/[key]/+page.svelte` (`csr=false`, one shared `web/src/lib/EventDetail.svelte` over the `KitEventDetailModel` shape, existing `/islands/rsvp-button.js` + `/copy-link.js` + `/going-count.js`; JSON/ICS stay Hono-owned) | member (`member`/`list`/`events.page`, bridged viewer; disclosed attendee + own-RSVP subjects audited, anonymous releases with none) | Hono (`enabled: false`; enablement blocker: the RSVP companion — the detail read renews the sliding session post-release, matching Hono's re-stamp) |
| `GET /leaderboards/members` | `web/src/routes/leaderboards/members/+page.svelte` (`csr=false`, thin binding over `src/kit-members.ts`: same gate order, season/scope/activity grammar, ranking read and `private, no-store` as `src/leaderboards/routes.tsx`; the anonymous board-view log is queued by the load and written after the member-read boundary releases a 200, never inside its capture) | leaderboard (`leaderboard`/`list`/`leaderboards.members`, bridged viewer) | Kit (`enabled: true`; enabled after the executed parity journey below earned the fresh privacy verdict) |
| everything else | none yet (Kit `[...path]` catch-all → `honoFetch`) | — | Hono |

The member board and the held profile twins reuse the existing auth-status
controller for stale-tab recovery and bounded sign-out. The dispatch hook adds
it only to authenticated member full HTML GETs on these three owned manifest
entries, after the exact buffered response clears the member-read audit boundary.
Only then may it attach the signed read-only status probe; HEAD, fragments, data,
refused reads and public pages gain neither. The probe never authenticates a
member or renews the server session. Admin probe behavior remains separate,
including its existing fragment-cookie scope. Profile holds above remain unchanged.
`test/kit-member-auth-documents.test.ts` covers the real dispatch/bridge/audit/SSR
path; `ci/kit-member-auth-browser.test.mjs` executes two-page Chromium fixtures
against the minified controller (expiry versus 503, dirty drafts, successful,
refused and ten-second uncertain sign-out). The `a11y` job TAP-verifies all 15
browser cases; the Hono-only visual/Lighthouse gates do not exercise Kit routes.

Add one row per migrated route with its reads class (`public` routes render
outside the member-read boundary; anything else is member data). The gates
derive the expected `x-two-renderer` marker from the shipped manifest; a
hard-coded `"kit"` expectation is a finding.

### Dormant members directory

The [published privacy terms](../src/privacy-content.ts) cover audited profile
lookups by ID and the scoped member leaderboard. The saved leaderboard switch
applies to boards. The web roster records guild membership at last sign-in.
Neither establishes current directory membership or permission to list a profile.

The [unmounted directory boundary](../src/members-directory.server.ts)
requires a member session and an injected source and audit sink. It projects
only display name and a link to the existing profile for explicitly listed,
current members. It makes one capped read and requires an audit of fetched
owners other than the viewer before releasing the response. An empty or
self-only read needs no audit row. The synthetic SvelteKit build exercises the
boundary and the existing directory component. The installed Worker fixture
checks that the scratch route stays unavailable and both retired `/members`
forms return the same 404 with the binding unset or enabled. Synthetic sessions
verify that the neighboring profile still requires membership and an audited
read to release its contents.

Activation needs a separately authorized, current membership and directory
eligibility source that applies visibility before a storage-side limit and
deadline. The activation change also needs a distinct route and a view for the
approved fields. The synthetic display rank, activity, counts and search in
the fixture confer no data permissions.

## QA lane ordering

In the `check` job, Kit gates run after shell/runtime basics and before any
claim of journey parity:

1. Kit workspace install + `svelte-check` (shell basics)
2. `node ci/kit-preview-e2e.mjs` (archive route only: section contract,
   Hono pg-proxy bundle vs Kit SSR bundle, plus the browser shell fixture)
3. `node ci/kit-parity-gates.mjs` (unit by default, preview when both
   preview URLs are set; unit mode exercises the home OAuth and invite-fallback
   states and the hot-zone and member-board branches on fixtures — per-entry
   iteration over every `PARITY_ROUTES` entry, including the four
   hot-zone paths, `?page=2` and the admission variants, happens only
   in preview mode)
4. `npm run build --prefix web`, then `node ci/check-kit-perf.mjs` (worker +
   generated-asset budgets against the measured baselines)
5. `node ci/kit-worker-e2e.mjs` (built Worker archive route; `/about` and
   `/faq` Kit marker, public cache header, CSP leaf hash and zero-stylesheet
   contract; API dispatch, cross-origin form refusal, public favicon and the
   native event-read benchmark below)

Steps 1–5 spend no logins. Step 3 runs in unit mode in CI: no workflow sets
the preview URLs or `KIT_PARITY_QA_TOKEN`. Preview-mode member-board checks
are an operator-run gate and spend one QA login per base only when the token
is set. The only authenticated Kit-parity journey in CI is `e2e:kit-parity` in
`browser-smoke` (member board, one shared QA login); the critical `npm run e2e`
journeys in the same job log in separately. The parity suite's raw
no-JavaScript API checks fetch all four hot-zone paths on both targets
(`e2e/kit-parity/parity.spec.ts`, "index and signals serve aggregate grids").
Its rendered browser journey loads `/hotzones`, follows `/hotzones/joins`, and
loads `/hotzones/voice` and `/hotzones/games` at desktop (1280×800) and
mobile (390×844) widths ("hotzones … shows the grids and follows signal nav"),
asserting the acceptance contract below. CI also covers shared helper
branches through the canonical `/hotzones` fixture in the step-3 unit contract
and the hot-zone Vitest suites. Preview fetches are operator-run evidence, not
CI evidence.

### Native event-read benchmark

The built Worker fixture measures anonymous HTML `GET /e/:key` through the
native Kit dispatcher using its existing loopback detail flag. It seeds a
published event in disposable Postgres and requires a Kit-marked 200 with the
seeded title for every sample. Each trial starts a fresh Worker at each latency
level. Cold is its first event request after static readiness, and warm is the
immediate repeat to that Worker with a warm isolate. Postgres stays running
across trials. Either request can open new database connections.

The receipt counts PostgreSQL `CommandComplete` frames per request, including
transaction control. Separately, it estimates critical-path DB round trips by
dividing the difference in minimum full-response latency at 0 and 16 ms of
added TCP round-trip latency by the measured added delay. Each Worker's
proxy is calibrated with five sequential `select 1` exchanges, and the receipt
records `calibratedRttDeltaMs`. The estimate includes PostgreSQL
startup and authentication exchanges for each new connection on the critical
path. It reflects the fixture's direct Postgres connection behavior. Use the
reported connection counts when comparing runs, since Hyperdrive pools
upstream connections. Pipelined and concurrent commands can share a round
trip. The receipt includes three samples per phase and latency, the fastest
sample at each latency used for the estimate, and elapsed time to response
headers and full body. Fastest samples with neither SQL statements nor
connections report zero round trips. If those samples did different DB work
(`comparable: false`), or DB work occurred and latency did not increase, the
receipt reports an inconclusive estimate (`null`) and retains the samples.

CI runs the benchmark in a dedicated `check` step after Worker parity and
stores the JSON receipt in the job summary, logs, and `kit-event-read-benchmark`
artifact. `sourceSha` identifies the Git checkout, and `pullRequestHeadSha`
identifies the head on PR runs. A revision field is `null` when its source is
unavailable. CI connects directly to the `check` job's Postgres service. To
run locally, use a built Kit Worker and a dedicated, migrated disposable
`kit_event_benchmark` database owned by the `kit_event_benchmark` role with
the fixture password `ci`.
Set `KIT_WORKER_TEST_DATABASE_URL` to that database on `127.0.0.1` with an
explicit port, then run `node ci/kit-worker-e2e.mjs --event-read-benchmark`.
The runner writes `artifacts/kit-event-read-benchmark.json`.

### Voice and games rendered acceptance contract

The public, read-only browser journey in `e2e/kit-parity/parity.spec.ts` pins
this contract; it adds no new fixture, credential, staging/production data dependency, login, screenshot
baseline, or route. Run it on both the local Hono worker and built Kit Worker,
for each viewport above. Assertions are observable rendered-page behavior:

- **Voice page:** direct load `/hotzones/voice` returns 200 HTML; the visible
  heading is `voice hot zone`; the page explains that voice activity is a
  season-independent seeded estimate pending bot event-store calibration and
  shows a numeric total estimate. The one rendered grid is a labelled, focusable
  scroll region containing a table with weekday rows and hour columns; its
  caption is `Season-independent seeded estimate of voice activity (hours in UTC)`.
- **Games page:** same contract for `/hotzones/games`, with `games` substituted
  for `voice` in the heading, estimate copy and caption.
- **Navigation:** from `/hotzones`, each Voice heatmap and Games heatmap link
  is visible and navigates to its matching page. Each signal page's visible
  cross-signal links include All hot zones, joins, voice and games. Preserve
  the existing Joins heatmap path as a control; it remains a live aggregate,
  not an estimate.
- **Desktop and mobile layout:** each page has exactly one grid region and no
  document-level horizontal overflow. At 390×844, its 42rem-wide table remains
  horizontally scrollable inside the labelled region (not the page); at
  1280×800 the region remains rendered without clipping the page.
- **Public/privacy contract:** each target is guest rendered, has no sign-out
  control or member identifiers, retains `noindex, follow`, a canonical link,
  and `public, max-age=300`; the Kit response carries the manifest-derived
  Kit marker (pinned as `kit`) and Hono carries no renderer marker. Voice and
  games remain estimates even when the joins fixture has live data.
- **Failure/empty boundaries:** malformed `?season=bogus` returns 400 before
  a grid, an unknown signal returns 404, and a database outage maps to 503;
  these are status/error contracts, not alternative rendered success screens.
  Existing raw API/unit checks cover malformed season and unknown signal;
  injected loader tests cover the outage mapping. No deterministic empty-data
  browser state is currently seeded, so zero-join rendered behavior is outside
  this browser contract (the shared helper's null-DB branch is unit-test scope).

The existing loopback workers and parity fixture already serve these anonymous
GET pages; the browser context blocks external requests. The current journey
needs no QA login (the single shared login belongs to the member-board tests).
Keep data assertions fixture-stable: pin semantic labels, grid dimensions and
nonnegative numeric totals rather than the seeded WhatPulse cells or a live
join-count value.

In `browser-smoke`, after the seed and before any browser journey mutates
shared state, the dedicated `events-index.visual.spec.ts` captures the Kit
`/events` page. Kit dependencies/build and this visual run precede the Hono
visual suite and critical browser journeys. The full `parity.spec.ts` run stays
after the critical journeys. Each parity worker spends one shared QA login and
inserts one ranking RSVP in the disposable test database before the first
cache-settling read. Teardown deletes only that worker's inserted row. This
ordering keeps both visual suites on the clean seed state. The parity run is
followed by `node ci/check-kit-parity.mjs` (loud ledger).

One baseline integrator owns `e2e/visual/__screenshots__/` and
`e2e/visual/__screenshots-kit__/`: parallel migration cards never commit
baselines directly; they attach `*-actual.png` evidence and the integrator
reviews and commits. This keeps the 18 Hono baselines attributable.

## Pure-Hono route parity goldens (`ci/parity/`)

Every later migration card must show it changed no route contract compared
with **pure Hono**, not with the strangler Kit build: that build already
differs before its hook runs (trailing-slash 308, method handling, automatic
304). So the goldens are recorded from root `wrangler.jsonc` (main
`src/worker.ts`) and never from a Kit or staging Worker.

- `ci/parity/record.mjs` runs the target Worker under `wrangler dev --local`
  (never `vite dev`) behind `ci/parity/harness.ts`. Each run gets a fresh clone
  of one migrated template database seeded by `ci/parity/fixture.mjs` (the
  `e2e/seed.mjs` events, member and moderator users, one member profile and
  member, moderator and expired sessions). Seeded timestamps are fixed,
  because the feeds publish `updated_at`. The template keeps a copy of every
  table and sequence in a `parity_seed` schema, and `parity_seed.reset()`
  restores them before each vector, so no golden depends on an earlier
  vector's writes, session rotation or queued jobs. The
  harness freezes the JS clock at 2026-07-01T12:00:00Z, reseeds
  `crypto.getRandomValues`/`randomUUID` per vector, derives `cf-ray` and the
  throttle client key from the vector id, and answers outbound fetches only
  from the shared Discord fixture (`e2e/discord-stub.ts`).
- The matrix (`ci/parity/vectors.mjs`) covers all of
  `test/fixtures/route-inventory.json`, every file under `public/` and every
  `ROUTE_MANIFEST` GET path. Per path: all seven methods (unsafe ones as a
  same-origin empty form), `Accept` HTML and JSON, member, moderator, expired
  and forged-signature sessions, trailing slash, the `__data.json` suffix,
  `%2F` and `%25`, multi-segment values for `{.+...}` params (`/e/a/b.md`,
  `/events/a/b.ics`), and `If-None-Match` exact, `W/` and `*`. Per unsafe
  registration: cross-origin and missing Origin, `Accept` HTML and JSON,
  `text/plain` and JSON bodies, a body one byte over 1 MiB, each session, wrong
  and malformed bearers and wrong and valid QA tokens where the route takes
  them. Bearer routes also get the wrong and malformed bearers on GET, and the
  ops-overrides routes get the fixture operator bearer on GET and each write method;
  `check:route-parity` fails unless that bearer gets past the 401. Source
  evidence and agent events are disabled in the fixture (404 before the bearer
  check), so they get no valid-bearer vector. Four throttle bursts (`/join/discord`, `/auth/discord`,
  `POST /logout`, `/events`) record the response after the limit.
- Each response keeps status, the full header set, Set-Cookie names and
  attributes, the body sha256 (and a JSON shape for JSON), the request-log
  route and its tail alert-line label (`tail/worker.ts` `ALERT_ROUTES`), any
  `error.alert` route and the outbound calls attempted. `date`,
  `x-request-id` and `cf-ray` values, cookie values, CSP nonces and the
  `Retry-After` value are masked. So are 32-hex asset `ETag` values: under
  `wrangler dev` they hash the file's absolute path and mtime, which change
  with every checkout. The app's own 64-hex sha256 ETags are kept.
- Goldens live in `test/fixtures/parity/hono-<sha>/`, where `<sha>` is the
  newest commit that changed a runtime input (`src`, `public`, `tail`,
  `drizzle`, `wrangler.jsonc`, `package-lock.json`). `index.json` records the
  git trees of those inputs and of the harness, plus the coverage map. To
  re-record, copy the `route-parity-<sha>` artifact from the `check` job into
  that directory unchanged. The recorder (`ci/parity/golden.mjs`) writes one
  vector per line and stores each request header set, response header set,
  Set-Cookie list and body descriptor once, in the `shared` table of
  `index.json`, keyed by a sha256 prefix; a vector holds only `"=<key>"`.
  `loadRecording` expands the table before any comparison and fails on a
  missing key or an unused entry. This keeps a re-record diff small (a changed
  CSP is one table line) and the set under GitHub's 20,000-line pull request
  diff limit; past it the diff API returns 406 and Devin Review fails without
  reviewing. Biome skips these directories. The committed set was
  recorded at `9822a6e60c6b2229c8b823bb481c87fb29fa85c9`.
- `test/fixtures/parity/signed-cookies.json` holds `hono/cookie` vectors for
  every cookie `src/` signs (`node ci/parity/signed-cookies.mjs --write`).
- `npm run check:route-parity` (the `check` job) records pure Hono twice and
  fails on any difference. While the runtime inputs match the committed
  goldens' `index.json`, it also fails if a fresh run differs from them; once
  `src/` moves on it prints a notice instead, and the next parity card
  re-records before comparing. `node ci/parity/compare.mjs --baseline <golden>
  --config <wrangler config>` records any other Worker and compares it.

| Route group | Goldens | Owner today |
| --- | --- | --- |
| Public pages (`/`, `/about`, `/faq`, `/rules`, `/privacy`, `/join`, `/community`, `/discord`, `/login`, `/members`, `/hotzones*`, `/events`, `/events/past`) | `routes/*.json`, `kit/hotzones_*.json` | Hono (Kit for enabled manifest entries on preview/staging only) |
| Markdown, feeds and SEO (`*.md`, `/events.ics`, `/events.rss`, `/events.json`, `/llms.txt`, `/robots.txt`, `/sitemap_index.xml`, `/.well-known/security.txt`) | `routes/*.json` | Hono |
| Event detail, RSVP and moderator event writes (`/e/*`, `/events/:key*`, `POST /events`) | `routes/e_*.json`, `routes/events_*.json` | Hono |
| Sign-in, OAuth, session and QA (`/auth/*`, `/logout*`, `/join/discord`, `/join/callback`) | `routes/auth_*.json`, `routes/logout*.json`, `routes/join_*.json` | Hono |
| Members, profile and leaderboard (`/profile`, `/members/*`, `/leaderboards/members`) | `routes/profile.json`, `routes/members_*.json`, `routes/leaderboards_members.json` | Hono |
| Moderator admin (`/admin`, `/admin/events*`, `/admin/featured*`, `/admin/activity-log`, `/admin/join-attempts*`) | `routes/admin*.json` | Hono |
| Bearer and staging-operator admin (`/admin/ops-overrides`, `/admin/queue/*`) | `routes/admin_ops-overrides.json`, `routes/admin_queue_*.json` | Hono |
| Public API, OpenAPI, MCP and agent ingress (`/api/public/*`, `/openapi.json`, `/mcp`, `/api/agent-events`) | `routes/api_*.json`, `routes/openapi.json.json`, `routes/mcp.json` | Hono |
| Health and version (`/up`, `/version`) | `routes/up.json`, `routes/version.json` | Kit for literal GET and HEAD when the [operational route gates](https://github.com/TogetherWeOwn/two-web-next/blob/f5b3e6b5ba08f198aa407f188fb3e36225c27b36/docs/kit-route-map.md#operational-endpoints) select it. Hono serves the fallback. |
| CSP sink (`/csp-reports`) | `routes/csp-reports.json` | Kit for literal POST when the [operational route gates](https://github.com/TogetherWeOwn/two-web-next/blob/f5b3e6b5ba08f198aa407f188fb3e36225c27b36/docs/kit-route-map.md#operational-endpoints) select it. Hono serves the fallback. |
| Alert probe (`/__probe/alert`) | `routes/__probe_alert.json` | Kit for literal POST when the [operational route gates](https://github.com/TogetherWeOwn/two-web-next/blob/f5b3e6b5ba08f198aa407f188fb3e36225c27b36/docs/kit-route-map.md#operational-endpoints) select it. Hono serves the fallback. Only canonical staging admits QA calls. |
| Wildcard middleware and branded 404 (`/*`, `/admin/*`, `/admin/queue/*`, `/members/*`) | `routes/ALL.json`, `routes/*_ALL.json` | Hono |
| Static assets (`public/**`) | `static/*.json` | Hono worker-first from `ASSETS` on the pure Hono Worker. The Kit Worker serves them from the edge with `web/_headers` ([`ci/kit-asset-routing.mjs`](../ci/kit-asset-routing.mjs)). |

### Approved route-parity exceptions

`ci/parity/compare.mjs` reads this table. A row approves one field of one
vector (`*` globs the vector key; field `*` approves every field). Each row
needs a reason; a row that matches nothing is reported. Hono-vs-Hono runs
take no exceptions.

<!-- route-parity-exceptions:start -->
| Vector (`file#vector id`) | Field | Reason |
| --- | --- | --- |
<!-- route-parity-exceptions:end -->

### Installed Worker teardown evidence

On ordinary manual dispatches, the installed live socket
and fan-out proof has its own job, XFS mount, and loopback Postgres service.
A ready pull request runs it when it changes the live socket inputs that the
workflow's scope job lists. Draft pull requests run no XFS proof.
Read its Worker and mount cleanup along with its Postgres stop and runner
container teardown. The browser and route assertions run in the main
installed proof. Cutover qualification runs the full installed proof there.

### All-off production configuration replay

XFS qualification (the `xfs-qualification.yml` workflow, [removed with the old setup layer](https://github.com/TogetherWeOwn/two-web-next/pull/3520), so it no longer runs) replayed the exact head and production origin on pure Hono and the installed Kit facade, using local assets, disposable Postgres and outbound stubs.
It retains both recordings, config/output hashes, the comparison and logs. Fixture admission failures and unapproved drift fail the run.
For apex HTML served by the Kit Worker, the comparison requires the two Cloudflare beacon paths in `script-src` alongside the original Hono policy. It compares all other directives and headers against the recorded baseline.

Kit-only `/_app` assets have separate status, validator, cookie and header checks. `public/` files are edge-served on Kit. Their reads must match Hono byte for byte (raw body digest) and header for header, without a request id, Worker route or Tail label. Other methods must return the asset layer's 405 with the reviewed security headers. The separate fatal proof does not fault-inject the all-off configuration.

After a passing replay, the same job uses locked Wrangler 4.164.0 with `versions upload --dry-run --no-bundle`. A private scratch config points `main` and `base_dir` at byte-verified copies of just `_worker.js` and `kit-adapter.js`, with one literal `ESModule` rule for the latter. The asset path resolves to the original installed directory, with the reviewed asset controls, bindings and all-off flags from the checked-in production config.

`upload-rehearsal.json` binds both config digests, both module hashes, the installed output and asset tree (including `_headers` and `.assetsignore`) to the replay's head, run and attempt. The verifier requires an exact two-part JavaScript module match and scratch cleanup. A mismatch fails the proof and leaves a sanitized receipt. The replay exercises source inputs through the fixture, not the serialized runtime. The dry run does not synchronize assets, validate remote assets or upload a Worker. Live Hyperdrive, queues, version metadata, tail delivery, edge routing, bot-backed counts/ranks and populated Discord event-binding responses are not verified.

## Journey gates (`ci/kit-parity-gates.mjs`)

Two modes, one assertion set per parity route:

- **Unit mode** (default, CI): hermetic — no database, no browser, no
  network, no secrets. It validates the shipped manifest, proves every
  assertion helper passes on a good fixture AND fails on planted mutants
  (no-main, no-skip-link, no-canonical, signed-in chrome, bare CSRF text,
  secret leak, wrong renderer marker: a gate that cannot fail on a planted
  break proves nothing), checks the readiness probe, distinguishes the
  member-chrome fragment from guest chrome, and ledgers the login journeys
  (member RSVP, moderator admin, profile edit) from the manifest: Hono-owned
  routes ledger as skipped WITH reasons — loud and countable until their
  routes migrate. The route-coverage catch-all considers any path listed in
  `PARITY_ROUTES` covered; that declaration is not proof of an executed
  browser journey. The heavyweight SSR
  byte-comparison stays in `ci/kit-preview-e2e.mjs`, which runs right before.
- **Preview mode** (`KIT_PREVIEW_URL` + `HONO_PREVIEW_URL`): fetches each
  `PARITY_ROUTES` entry from both deployed Workers and applies the same
  helpers to both (Kit: manifest-derived marker, Hono: always null),
  plus a framework-tolerant section comparison on the archive paths only
  (`ci/kit-section-contract.mjs`, same treatment as `kit-preview-e2e.mjs`:
  hydration markers, boolean attributes and `>` escaping are
  serializer-owned, never contract). Join, recovery, hot-zone and
  member-board entries carry `compareSection: null`: widget state, retry
  hrefs, live aggregates and per-viewer rows differ by design, so preview
  proves their structural contracts instead of equal bytes.

Per route the helpers assert: exact status, `content-type: text/html`, the
renderer marker matching the manifest (Hono side: always null), exactly one
`<main>`, skip link `href="#main"`, `aria-label="Primary"` nav, one
canonical link (archive/landing contracts; the recovery contract instead
asserts no canonical divergence — transient outcome pages ship none on
either renderer), the archive section testid (no-JS content: the Kit page sets
`csr=false`, so the contract is in the raw fetch body), archive noindex, the
shared island binder, no bare Kit CSRF text, guest-only account chrome, and
no secret-shaped content. The events contract adds the calendar island
identity, view toggles, search GET form, archive/subscribe links, markdown
alternate and the flash privacy invariant; the join contract adds the
one-click/invite actions, exactly one widget zone and the flash privacy invariant; the
recovery contract adds the shared shell markers (`recovery-heading`,
`recovery-retry`, `recovery-invite`), safe retry/invite hrefs and an
unconditional private, no-store pin. The static-leaf contracts (`about`,
`faq`) add the shared Leaf markers (h1 heading id, strap, `about-facts` /
`faq-list` testids with the first question group, the same-origin `/join`
action) and the public 3600s cache both handlers set. The preview readiness
probe on the Kit base requires HTTP 200. It accepts the Kit marker or Hono's
unmarked response because rollout flags control ownership separately from
the page manifest. `POST /api/*` must never carry the Kit marker.

The member-board journeys are the authenticated arm. In preview mode they
run only when `KIT_PARITY_QA_TOKEN` carries the staging QA token: the gate
spends one QA login per base (`POST /auth/qa/qa-member`), replays the
session cookie on the board fetches, and asserts the member contract
(member chrome, `private, no-store`, `noindex, nofollow`, scope nav, filter
form, rank/member/going table or empty status, no per-attempt fields, no
profile links) on the overall, relative, season and activity views, plus
the admission answers (guest 302 to `/auth/discord`, grammar 400s, never a
board). Without the token — or when a base answers the login without a
session — those journeys ledger as skipped WITH the reason, never as a
quiet pass. The signed-in non-member 403 cannot be minted by the QA seam
(both QA identities are members), so it stays pinned hermetically
(`test/member-leaderboard-seasonal-relative-acceptance.test.ts`,
`test/kit-members.test.ts`). The same journey executes in CI against the
local Hono worker and the built Kit Worker in
`e2e/kit-parity/parity.spec.ts`, which spends one shared QA login for both
targets: the session row is shared, and the spec re-signs the bearer token
with the Kit fixture's own synthetic secret (`ci/kit-worker-dev.mjs`) for
the Kit target, since the isolated fixture deliberately does not share the
Hono worker's signing secret. The Kit target answers from the Kit load
itself: the fixture worker carries `KIT_PARITY_FIXTURE_MEMBER_BOARD=true`,
which `fixtureManifestFor` (`src/route-ownership.ts`) honours only for an
http loopback `APP_URL`, enabling just this entry in the fixture's manifest.
The shipped manifest now owns the board on Kit everywhere deployed, so the
fixture flag is redundant for this entry; returning the shipped entry to
`enabled: false` restores Hono ownership as the rollback.
The spec asserts the `kit` renderer marker on the Kit target for the served
board, so a fixture that stops owning the route fails the journey instead
of silently comparing Hono against Hono.

Exit codes mirror the staging gate: 0 pass, 1 journeys failed, 2
misconfigured (one-sided URLs, non-allowlisted hosts) or all-skipped/empty
ledger. An unexecuted suite can never report a quiet green: never add a
quiet skip precondition without a reason string.

## Preview URL pairing and allowlist

Set both `KIT_PREVIEW_URL` and `HONO_PREVIEW_URL`, or neither (unit mode).
Exactly one set exits 2 before any fetch. Each URL must be an `https:`
origin with no credentials, port, path, query or fragment, and its host must
be staging-allowlisted: `next.togetherweown.com` (staging) or
`*.workers.dev` (preview). Anything else — `http:`, apex/production hosts,
ports, credentials — exits 2. The two URLs must differ (a paired check
against itself proves nothing). One address variable owns the local fixture
too: `KIT_WORKER_ORIGIN`, else derived from `KIT_WORKER_PORT` (the port
`ci/kit-worker-dev.mjs` listens on).

## Visual gates

- The 18 Hono baselines in `e2e/visual/__screenshots__/` remain attributable:
  `playwright.visual.config.ts` keeps `updateSnapshots: "missing"` (CI never
  rewrites an existing baseline) and the wiring test pins the spec's baseline
  directory. See `docs/visual-regression.md` for the accept flow.
- Kit redesign baselines live in `e2e/visual/__screenshots-kit__/` only.
  `ci/kit-visual-accept.mjs` writes ONLY under that directory — the
  destination is fixed, not derived from artifact paths, so it can never
  touch the Hono baselines — and reads ONLY the Kit suite's own folders
  (`test-results-kit-visual/`, `test-results-kit-parity/`,
  `__screenshots-kit__/`), ignoring Hono actuals in the shared failure
  artifact. Use `node ci/kit-visual-accept.mjs [--dry-run] [--format json]
  <artifact-root>` for Kit-only acceptance. Actual replacement authority comes
  only from the existing exact `test-results-kit-visual` or
  `test-results-kit-parity` segments inside the artifact; baseline copies
  retain the existing `e2e/visual/__screenshots-kit__` path. Hono and
  unrelated/lookalike screenshots have no Kit replacement authority. The
  extraction folder's name is not a suite marker. The Kit visual config has
  its own Playwright output directory so the later parity run cannot clear
  visual actuals before artifact upload. When an actual and its stale
  committed baseline share a destination, the reviewed actual wins; distinct
  actuals still refuse. Inspect every expected, actual and diff image in the
  failed run's artifact before running
  `node ci/kit-visual-accept.mjs <unzipped-artifact-dir>` (add `--dry-run` to
  preview the plan, `--format json` for a versioned verdict; unknown flags exit
  2 before any read, see `docs/visual-regression.md`). Suite ownership uses
  exact directory segments relative to that root: extraction folder names and
  substring-lookalike folders do not admit or exclude images. Copies under
  `__screenshots-kit__/` can add absent baselines or match existing bytes
  (no rewrite), but cannot replace a differing checkout baseline without a
  reviewed actual. Such a stale-copy conflict names the target and refuses
  the whole plan. Use a current artifact or review the matching actual, never
  delete the newer checkout baseline to force acceptance. Dry-run is read-only
  and validates the same authority as apply. Reject source symlinks (including
  root/ancestor links, descendants and cycles) and linked destination
  files/ancestors before directory creation or writes. The walk permits only
  regular files and directories, and existing baseline targets must be regular
  files: pipes, sockets and devices refuse with `IO_ERROR` before any read.
  Count the artifact root as directory level 1; exceeding 64 directory levels
  or 4096 visited entries (including ignored files and directories) refuses
  with `ARTIFACT_LIMIT`. Human and JSON reports sanitize filenames and stay
  within 16 KiB of UTF-8, with JSON `truncated` counts covering omitted entries.
  Display names are bounded diagnostics, not authoritative filesystem paths.
  Confine the resolved plan to the intended artifact and Kit destination roots. Preflight the entire
  plan and cache source bytes, preserving actual-over-stale-copy precedence,
  collision/stale-copy refusal, additions and identical no-ops. Refusal must
  not change destination or outside bytes. Do not delete newer baselines to
  bypass a stale-copy conflict. All source bytes and existing targets are
  preflighted before writes, including sources later superseded by actuals;
  unreadable files refuse without partial application. These checks do not
  promise safety against a concurrent hostile filesystem writer or rollback
  after an apply-time disk failure. Commit only the intentional changes in the
  same PR and explain each one; never regenerate the tree.
  `ci/visual-accept.mjs` ignores actuals from foreign suites and both
  `test-results-kit-visual/` and `test-results-kit-parity/`, as well as
  baselines under `__screenshots-kit__/`. An intentional redesign is a reviewed
  artifact committed in the same PR — reviewers treat a baseline change like
  code — never a silent regeneration. The
  [visual evidence lookup](visual-regression.md#evidence-lookup) maps each
  entrypoint to its command and attempt-specific artifact directories.
- [`playwright.kit-visual.config.ts`](../playwright.kit-visual.config.ts)
  selects only
  [`events-index.visual.spec.ts`](../e2e/kit-parity/events-index.visual.spec.ts),
  whose first-line `import "./member-board-viewer.visual"` also registers
  [`member-board-viewer.visual.ts`](../e2e/kit-parity/member-board-viewer.visual.ts).
  The entrypoint captures populated guest `/events` against the built Kit
  Worker at desktop (1280×800) and mobile (390×844), before mutable journeys:
  exactly three seeded upcoming rows and the zero-RSVP count must be present.
  The imported viewer suite uses offline Hono/Kit SSR fixtures with served CSS,
  aborts every browser request, and needs no live login or DB. Its 16 snapshot cases
  cross Hono/Kit × overall/relative × both widths × forced colors none/active.
  `member-board-viewer-<twin>-<scope>-<viewport>-<forcedColors>.png` is a
  viewport-only capture after scrolling, not a full-page capture. Assertions
  cover a visible viewer marker (a distinct outline/border in forced colors),
  readable sticky headers, opaque headers in normal colors, viewer visibility
  and no document overflow. These are fixture visual proofs, not authenticated
  deployed-board acceptance.
- Four additional fixture cases cover Events and Rooms Sparked at both widths.
  They check the visible `(you)` label in normal and forced colors, sticky
  header position after scrolling, and AA contrast for the header, viewer row,
  and empty and unavailable panels in the Ember palette.
- Separately, [`parity.spec.ts`](../e2e/kit-parity/parity.spec.ts) captures
  full-page `member-board-<view>-<viewport>.png` images against the built Kit
  Worker for default/relative (populated QA member) and season/activity (empty)
  views at both widths. It reuses the journey's single shared QA login. The
  same spec captures the guest archive's populated and out-of-range states at
  both widths. The populated state uses the deterministic seeded past row.
  It checks DOM/state parity for both states. These screenshots land in the Kit
  baseline directory too, but their actuals are in
  `test-results-kit-parity/`, not `test-results-kit-visual/`.
- `maxDiffPixels: 300` per screenshot (absolute, not a ratio), animations
  disabled, caret hidden; the full-page event, board and archive captures mask
  `<time>`. Raising the threshold or masking more needs its own PR with
  justification.

## Performance gates (`ci/check-kit-perf.mjs`, `ci/budgets/kit/`)

The owner decision of 2026-11-14 makes deployed-origin Lighthouse budgets
report-only until the Ember and SvelteKit migration is complete. Staging still
requires origin web-standards; Kit byte/count overages are advisory, not other gates.

Measured baseline 2026-10-12, ceilings at measured ×1.25 (raw to 512B, gzip
to 256B — the repository rule in `ci/budgets/README.md`):

- Worker entry `_worker.js` (read from the built
  `web/.svelte-kit/cloudflare/` output): exact raw/gzip ceilings.
- Server JS total (`web/.svelte-kit/output/server`, sourcemaps excluded):
  totals plus a file-count cap — dominated today by the Hono catch-all
  bundle, which is exactly what should shrink as routes go native.
- Client `_app/immutable` JS/CSS: totals plus file-count caps (hashed
  filenames would churn per-file ceilings).
- New chunks are counted; overages warn with measurements; incomplete inventory fails (exit 2). Raising a
  ceiling needs an explicit decision explaining the growth; never relax a
  budget to make CI green.
- `startup.maxMs` (60s, the same cold-start bound as
  `ci/kit-worker-e2e.mjs`'s listen) is enforced as the Kit webServer
  readiness timeout in `playwright.kit-parity.config.ts`: a worker that never
  becomes ready fails the run before any journey executes. The parity spec
  additionally records warm first-200 latency as a report annotation under a
  10s liveness bound.
- The canonical required measurement inventory is exactly the four groups
  above (worker `_worker.js`, server JS, client JS, client CSS), defined once
  in `ci/bundle-inventory.mjs` and validated before any artifact is read. An
  empty, missing, misspelled, substituted, extended, or noncanonical plan is
  an invalid plan (exit 2); the missing canonical `_worker.js` file is
  missing evidence (exit 2), not a breach. `--root <dir>` selects the
  measurement root, `--format json` emits a versioned report (stable
  `kit.worker`, `kit.server.js`, `kit.client.js`, `kit.client.css` group IDs,
  measured bytes, fixed `error.code` with `next_action`), `--dry-run` is the
  same read-only measurement, and unknown flags exit 2 before any subprocess
  or write.

## Parameterized journeys (`playwright.kit-parity.config.ts`)

`e2e/kit-parity/parity.spec.ts` runs the journeys — past-archive
paging and refusals (including successful Older/Newer/Back turns over 24
seeded rows that `afterAll` sweeps), the events list (seeded row, calendar
island contract, JSON read staying Hono-owned, normalized calendar-section
equality), join-landing funnel, auth-recovery outcome, hot-zone grids and
signal navigation, public feeds/SEO, reserved/API surface, cross-origin
refusals, and the authenticated member-board journey (guest bounce, member
views, grammar refusals; one shared QA login) — against both the Hono worker
and the built Kit Worker in one run. The fixture-based unit contract and
hot-zone Vitest suites also run in CI; preview fetch is an operator-run check.
Bodies are origin-normalized before comparison (Hono pins the virtual
staging origin, Kit pins its own `APP_URL`; host strings differ by design).
The `webcal://` feed origins normalize to a distinct token from the
`https://` origins, so the subscribe-link scheme stays in the contract,
sections compare through the shared framework-tolerant treatment, renderer
expectations are per target (Kit: manifest-derived, Hono: always null), and
the archive page is driven at desktop and mobile widths with a horizontal
overflow assertion and a page-error watch. Seeded rows pin non-empty
collections so an empty fixture cannot pass silently.

The generated loopback Kit Worker enables `KIT_ROUTE_EVENT_WRITES` for the
synthetic RSVP and moderator event-write journey. The journey verifies renderer
selection, body and role refusal, persisted waitlist rank and scoped withdrawal,
the native form response, and the moderator lifecycle on disposable Postgres.
The live rollout ledger derives its login journey entries from
`ROUTE_MANIFEST` and records Hono-owned routes as
`skipped: <route> not Kit-native` with reason strings — loud, countable,
never quiet green, and never a `test.skip` call (the floor forbids new
skips). The uncovered-route catch-all considers a route covered when its
base path appears in `PARITY_ROUTES` (`isCoveredByExecutedRun`); a `:param`
pattern is covered only by a concrete numeric-id instance of the pattern
itself (never by a static sibling). This declaration alone does not prove a
browser journey ran. `/about`, `/faq`
and the four hot-zone paths clear the catch-all because their base paths are
listed, not because that catch-all checks an executed journey; the step-3
fixtures and operator-run preview are separate contract evidence. Executed
parity journeys cover GET/HEAD `/events/past`, `/events`, `/join`,
`/auth/recover`, `/leaderboards/members` (the member board also runs
authenticated) and the moderator `/admin/join-attempts` pair (guest bounce,
member refusal, moderator list, and a canonical missing detail id in
preview; the served detail is pinned by the unit fixtures and the hermetic
Kit suites because no seeded attempt id is stable on staging). Hot-zone coverage is distinct: the suite performs raw
no-JavaScript API checks for all four paths and the two-width browser journey
renders `/hotzones`, `/hotzones/joins`, `/hotzones/voice` and
`/hotzones/games`, with the voice and games content assertions in
[Voice and games rendered acceptance contract](#voice-and-games-rendered-acceptance-contract).
The unit contract exercises shared contract branches on canonical
fixtures (one synthetic `/hotzones` shell, one member-board fixture, the
`/about` and `/faq` leaves); per-path coverage of all four hot-zone signals
also comes from API checks (and preview mode when an operator runs it).
Hot-zone Vitest suites run in CI. Preview fetch is an operator-run check, not
CI evidence.

## Security

No tokens, session cookies, Discord secrets or PII in any artifact, log or
ledger. Public journeys (archive, join, recovery, feeds/SEO,
reserved/API) send no QA token and run with no logins; the hot-zone unit
contract also sends no token; the one shared
authenticated journey is the member board — one shared QA login in
`e2e:kit-parity` (bearer replayed to both targets, re-signed for the Kit
fixture secret) and one login per base in preview-gate mode only when
`KIT_PARITY_QA_TOKEN` is set. Every compared body is scrubbed and the gate
ledgers are scanned for token shapes before upload. Token-bearing requests
elsewhere go through `e2e/qa-request.mjs`; the failure-only scrub
(`ci/scrub-qa-token.py` pattern) is the backstop. A token found in an
artifact is exposed: report it to the COO the same hour.
