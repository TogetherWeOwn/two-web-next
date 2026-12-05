# Hono registration to Kit target plan

Baseline: `origin/main` at `8fd5a826f999214f435fdd8abc87484b25666f4d`.
The existing mounted-router inventory fixture has 116 distinct method/path entries;
`test/route-inventory.test.ts` checks it against the mounted app in CI. The
snapshot test also compares its method, path and auth labels with mounted
registrations and rejects malformed registration fields, duplicates and stale rows;
it does not validate proposed targets or migration behavior.
The earlier shared-control source audit was pinned
to `0b867c1842c6b516846d3fc28242d9c29ae0c7b9`; refresh its evidence for this
baseline. The subsequent public API unknown-path JSON fallback is a global error
handler, not a mounted registration, and must also be covered at cutover. The
route map is a source-preparation snapshot, not evidence of live traffic,
parity, an authorization decision, or permission to flip ownership. The map's
auth labels are the inventory's reviewed policy labels, not an enforcement test.

`test/fixtures/route-kit-map.json` records proposed targets and migration
classifications. API rows use the closed API slice and family allocation; page
cutovers and cross-family controls instead identify their responsible source and
owner without inventing a dispatch family. Middleware registrations are separate from endpoints. The RSVP
`ALL` registration and explicit admin 405 handlers are method fallbacks, not
middleware. The snapshot test checks registration drift and auth labels, but
does not validate classifications. The completion declaration guard checks mapped
target files for attempted completion; classification validation remains follow-up work.
Completed page sources also need their server-load
files; `/events` is an HTML-rendering endpoint rather than a Kit page. No slice
is certified complete by this snapshot, even if its target files exist.
Target paths for unfinished slices are proposals, not promises that a route
already exists. [ADR 0002](adr/0002-api-migration-amendment.md) prefers
endpoint-rendered Svelte for rejected native forms, subject to built-Worker
proof; the map's alternative targets have not yet been reconciled with that
direction and still prevent completion of the relevant slice. Legacy method,
URL, auth, validation, applicable entered values, errors and no-JavaScript
response contracts remain required.
Publish and duplicate can also re-render the event editor on validation failure;
RSVP instead returns a branded HTML refusal. Event API create/edit accept form
media types as well as JSON despite returning JSON. These distinct contracts
must not be collapsed into a single presumed form mechanism.
The global middleware chain applies to each consuming slice before cutover;
API-10 is its final retirement checkpoint, not permission to defer controls.
The mounted-chain audit identifies global response decorators, host and origin
checks, the admin and queue guards, and the member gate and read boundary. Its
consumer list is conservative for conditional HTML responses and does not cover
per-route shared budgets, body limits or fragment session/cache controls. Before
using that list to certify a checkpoint, join the source audit's route, method
and response-branch evidence matrix to this map and exact-head passing tests; a
single cited test or hook file cannot establish every applicable behavior. The
completion declarations in the fixture remain empty: the guard rejects every claimed
API slice and page/shared source until case-level evidence is integrated, even when
target files exist. API-10 is a retirement checkpoint rather than an ordinary
mapped slice; its completion declaration is also rejected until evidence is integrated.
Named matcher targets remain unsupported by the structural artifact check.

When expanding the shared-control audit, assign `POST /csp-reports` to API-3's
operations family, not API-9: the operations retirement register names the CSP
sink. Its separate bounded reader returns 204 on oversize or read failure; do
not substitute the generic body-limit 413 cases. The audit's API-9 label for
this route is not a change to the slice allocation. This source reconciliation
is not proof of branch reachability or passing parity tests.

Flags identify contracts requiring migration review, not proof of parity. `pageAndEndpoint` flags a planned Kit page and endpoint sharing a
route, where Kit's Accept routing or `Vary: Accept` needs review; it does not
mean that a Hono handler itself negotiates on Accept. Regex rest targets also
need their named matcher files before their slices can be complete. File existence
is only a completeness signal: it does not prove that a hook implements every
mapped gate or that a shared endpoint implements each method. Migration parity
and matcher precedence require separate behavioral tests.

The `/e/:file{.+\\.md}` target remains unresolved. Terminal matched-rest routes
rank below required `[key]` routes. The dormant per-event ICS endpoint uses
`/events/[key].ics` for the single-segment form. With feeds enabled, the hook
also dispatches the remaining Hono-matched ICS paths to the shared calendar
handler. The snapshot test checks inventory drift and the hosted Worker fixture
checks both ICS branches and their neighbors.

## Current-main source checkpoint

At `db46efed024e20b6bf823658767b8e3f8b4e04ac`, the tracked source delta
since the map's introduction at `57f1abbc25d0b39a77d83b46eb8b803b0249bb66`
contains only `src/route-ownership.ts` and the inactive Kit Worker facade and
response modules under `src/`. The inventory fixture, inventory helper and Hono
entry point are unchanged in that interval. The map currently has 116 rows:
99 endpoints, 11 method fallbacks and six middleware registrations; 86 are
allocated to API slices, 25 to page cutovers and five to cross-family controls.
This is a source-delta checkpoint, not a fresh mounted-app execution or a
classification validation. The existing inventory and snapshot tests must run
on the exact candidate head; their passing results are not asserted here.

The separate [case-evidence integration](https://github.com/TogetherWeOwn/two-web-next/pull/2310)
is in flight. It must not be mistaken for executed route parity, and this map
must remain incomplete until applicable case evidence is integrated and passes.
Concurrent page work includes the [home hero](https://github.com/TogetherWeOwn/two-web-next/pull/2294),
[home event band](https://github.com/TogetherWeOwn/two-web-next/pull/2295),
[calendar grid](https://github.com/TogetherWeOwn/two-web-next/pull/2289) and
[event seat card](https://github.com/TogetherWeOwn/two-web-next/pull/2291).
These are in-flight work, not proof that the corresponding page ownership or
response contract has changed. Reconcile their landed heads before any related
cutover or completion claim.

## Ownership overlaps

Consult `src/route-ownership.ts` for the current method-aware manifest and
`stagingManifestFor` for staging restrictions; a Kit file alone is not an
ownership entry. Shipped manifest entries marked enabled include GET `/events`,
`/events/past`, `/about`, `/faq`, `/admin/join-attempts`,
`/admin/join-attempts/:id`, `/hotzones`, concrete hotzone signal paths, and
`/leaderboards/members`. With the generic Hotzones flag unset, the Hono
`GET /hotzones/:signal` registration overlaps only the concrete signal paths.
Other manifest page entries include disabled admin, profile and event-detail
reads. The Admin dispatcher gates ownership for moderator pages and legacy
bookmarks separately from the default manifest. Exact static entries take
precedence over parameter patterns, and HEAD follows GET.
`STEAM_LINKING_ENABLED=true` selects Kit for GET and HEAD `/profile` on the
configured origin through a separate dispatch decision.

In particular, `GET /events` is enabled in the shipped manifest while the
separately registered `POST /events` has no matching POST ownership entry and
remains Hono-owned. The staging manifest may differ. This distinction matters
when the read and write families are migrated independently.

The standalone resolver accepts a dormant reservation release list for future
families. Each release requires an enabled manifest entry for the same method
and literal pathname. HEAD follows GET. Encoded aliases and Kit data URLs
remain reserved, as do adapter assets that reach the resolver. Dynamic feed
admission does not release any reserved path.

After Ember changes land, re-take and validate the mounted inventory, route map
and pure-Hono golden evidence against the then-current main revision. This
refresh is mandatory before shared dispatch integration or any production
family flip; this earlier snapshot does not satisfy that release checkpoint.
[`hooks.server.ts`](../web/src/hooks.server.ts) runs capture admission before
the existing request dispatcher. The dispatcher checks host and ownership
before Kit's same-origin check, shared session bridge and route guards. The
family selector runs only when the existing ownership lookup falls back to
Hono. Each family requires its own binding set to the literal string
`true`. A candidate must match the original method, pathname and mounted Kit
route ID. Static entries may release exact reserved pairs. Dynamic entries
require a pathname predicate and an explicit literal-path release to take
ownership of a reserved path. HEAD follows
GET. Conflicting claims and overlaps with disabled page ownership entries
fall back to Hono.

### Generic Hotzones signal matcher

`KIT_ROUTE_HOTZONE_SIGNAL=true` lets Kit own GET and HEAD for an unknown
single segment on the mounted `/hotzones/[signal]` route. Kit uses the same
HTML refusal as Hono, checking the season first (400) and then refusing the
unknown signal (404). Neither refusal spends the public-read budget. The
three recognized signals (`joins`, `voice`, `games`) use their exact selectors,
including percent-encoded spellings that resolve to those same names.

The mount and allowlist are case-sensitive. Case variants of a signal are
unknown signals. A different mount case, trailing slash, empty or extra
segment, malformed encoding, or another HTTP method keeps the Hono answer.
The generic flag excludes Kit data requests and encoded data suffixes.
Existing data requests for the index and exact signals follow their page
selectors. The installed XFS Worker fixture compares direct Hono, the
default Kit Worker, and the opt-in worker for these boundaries.

### Browser authentication endpoints

`KIT_ROUTE_AUTH=true` selects Kit for GET and HEAD on `/auth/discord`,
`/auth/discord/callback`, `/auth/discord/redirect`, `/auth/status`,
`/join/discord` and `/join/callback`, and POST on `/logout` and
`/logout/everywhere`. It also selects POST on `/auth/qa/:identity` when
`APP_URL` is exactly the staging URL. Other flag values, encoded aliases,
trailing slashes, Kit data URLs and other methods keep Hono's answer.
The `/join` and `/auth/recover` documents have their own ownership policy.

Kit calls the shared Discord callback controller directly after route admission.
The full Hono app calls it for the fallback route. Both owners check the signed
state and consume the same one-time `auth` journey before provider exchange.
An in-flight sign-in can complete across a flag change. HEAD runs the callback
with the same effects and headers and returns no body. Kit checks host and
origin before the shared handlers run. The logout body cap runs
before the shared logout throttle and session revocation. The Kit status
endpoint calls the shared public-read guard and liveness check directly.
Both owners return private, Cookie-varying JSON without issuing or clearing
cookies, and HEAD returns the same status and headers without a body.
Kit serves the legacy login redirect directly. Both owners use the first
decoded `next` value, apply the shared return-path guard and respond with a
bodyless, private no-store 302 to `/auth/discord`.
The Kit login initiation endpoint calls the same controller as the Hono
rollback route. Both spend the `login-redirect` budget before sweeping and
issuing the `auth` journey. Both set the signed state and guarded return
cookies before sending the Discord authorization redirect. HEAD runs the
same initiation and returns no body.
Kit runs the shared Join initiation controller directly. GET and HEAD spend
the same per-client budget as the callback before sweeping and issuing the
one-time `join` journey. Both owners sign the same state, source and return
cookies. Kit calls the shared Join callback directly. Non-error oversized
code and state return expired-link recovery before spending the shared budget.
Both owners can consume the journey across an ownership change, and retry
links keep the safe `next` and `source` parameters. A visible GET recovery
keeps the expired-write and freeze notices. HEAD keeps callback effects and
headers, leaves the expired-write notice pending and returns no body.
The staging QA POST keeps the same identity and token gate before the action
body cap, throttle and session issuance. Production refuses QA sign-in even
if an auth flag and QA token are present.

The hosted installed-Worker fixture exercises both owners with synthetic
sessions and mocked provider responses, including no-JavaScript sign-out and
Join recovery.
Keep the binding unset in deployed configurations until the exact candidate
qualifies through the [production release gate](../CONTRIBUTING.md#production-release-gate).

### Admin serving

`KIT_ROUTE_ADMIN=true` enables moderator pages, native admin form POSTs, and
the operator overrides endpoint on canonical staging or HTTP loopback.

The operator endpoint uses its bearer independently of the moderator cookie. The
global hook forwards unowned Admin paths and methods to the existing Hono guard.
Event and featured create and update forms keep their default actions on the
collection and editor pages. Other admitted Admin actions use their dedicated
endpoints.

The featured create, update, delete and unpublish POSTs follow
`KIT_ROUTE_ADMIN`, including the Ember requirement on production cutover
origins. Clearing Admin ownership returns those POSTs to Hono. The dedicated
Kit delete and unpublish endpoints invoke the shared featured controller for
native forms and direct POSTs. Create and update use the Kit hook's form action
dispatch. Same-origin and moderator admission precede the body cap, which runs
before the admin-write throttle.

`POST /admin/featured` and `POST /admin/featured/:id` use the 256 KiB
editorial cap. They preserve form values on validation or baseline refusal and
redirect to the saved record with 303. Update checks a canonical ID and
rechecks the save baseline in the transaction. Delete and unpublish use a
4 KiB cap and redirect to the list with 303. A committed change writes one
audit receipt and retires the guest homepage cache. Deletion records the full
locked slot snapshot. A repeated withdrawal redirects to the list. A repeated
deletion returns the branded 404. Neither repeat adds an audit row.

`POST /admin/events` follows the same Admin and Ember origin rules. Kit invokes
the shared event create controller for native forms and direct POSTs. Both
owners apply the 64 KiB cap before the admin-write throttle and form parsing.
Malformed multipart submissions return 400. Validation reports event and
recurrence errors together at 422 and retains the submitted values. A successful
create commits the draft or draft series with its audit receipts and redirects
with 303 to the saved draft. Draft creation sends no write-back jobs.

Kit uses the shared update controller for native and direct
`POST /admin/events/:key` under the same ownership, 64 KiB cap and throttle.
Baseline or validation refusals retain the draft and hide the RSVP roster.
Successful saves commit and audit before any due write-back and return 303.

On canonical staging, `KIT_ROUTE_ADMIN_QUEUE_REDISPATCH=true` selects Kit
for `POST /admin/queue/failed/:id/redispatch` with a literal path and a single
selector segment. Clearing the flag returns the POST to Hono. Each owner
requires the existing queue operational flag, an explicit same-origin
header and the configured moderator operator. Both use the same 4 KiB
action cap, admin-write throttle, one-row source reconciliation and
audit-before-dispatch contract. The Kit endpoint calls the shared guards and
redispatch handler directly. The installed Worker fixture checks both owners
with disposable Postgres, synthetic moderator sessions and a stub queue.

`KIT_ROUTE_ADMIN=true` selects Kit for literal GET and HEAD on the legacy
event bookmarks `/admin/events/create` and `/admin/events/:key/edit` on
canonical staging and HTTP loopback. The apex and isolated cutover origins
also require `KIT_ROUTE_EMBER_PAGES=true`. The dispatcher admits moderators
before returning a 301 with no query. The create bookmark leads to
`/admin/events/new` and the edit bookmark leads to `/admin/events/:key`.
Eligible GETs renew the session. HEAD has no body and skips renewal. With
Admin ownership off, or for encoded or malformed paths, trailing slashes
and Kit data requests, Hono handles the bookmarks. POST to the literal
create path follows the parameterized event form controller under the
same Admin gate.

The event editor and saved public review both send `POST /admin/events/:key/publish`.
The dedicated Kit endpoint admits literal native and direct POSTs under the
Admin and Ember origin rules. Hono handles fallback through the same publish
controller. Both owners apply the 4 KiB action cap before the shared throttle.
An editor publish redirects to the editor. If a location is missing, the POST
returns a 422 editor document with saved values and their field errors. Kit
renders that document from its endpoint. A review publish redirects to the
public event, with fixed review error codes for a stale baseline or validation
refusal. The store checks the status and review baseline under the row lock,
commits the event and audit together, then hands off the queue job.

The event editor and events list submit native forms to `POST /admin/events/:key/cancel`.
The dedicated Kit endpoint admits literal native and direct POSTs under the
Admin and Ember origin rules. Hono handles fallback through the same cancellation
controller. Both owners apply the 4 KiB action cap before the shared throttle.
The store checks the status under the row lock, commits the cancellation and
audit together, then hands off the queue job. Draft and published events redirect
with 303 to the editor. For past and already cancelled events, Kit renders the
branded 422 at the POST URL with links to the editor, events list and dashboard.

The dedicated Kit endpoint admits literal native and direct
`POST /admin/events/:key/duplicate` requests under the Admin and Ember origin rules.
Hono uses the same duplicate-as-draft controller for fallback. Both owners apply
the 4 KiB action cap before the shared throttle. The store reads the committed
source without locking it. Success commits the copy and audit together and
returns 303 to the new draft, with zero write-back. Invalid stored fields
return a branded 422 at the duplicate POST URL with the source values,
field errors and a save form for the source event.

The event editor and events list submit native forms to
`POST /admin/events/:key/rsvp-pause` and `POST /admin/events/:key/rsvp-reopen`.
Kit admits those forms and direct POSTs through the same Admin and Ember origin
rules as the other event forms and calls the shared RSVP transition controller
from its dedicated endpoints. Hono calls it on fallback. Both owners apply the
4 KiB action cap before the admin-write throttle and redirect to the editor
with 303 on success. A refused transition returns 422 with links to the editor
and events list. The store commits a changed RSVP flag, audit and any FIFO
promotion together before queue handoff. Replaying a transition on an eligible
event returns the same redirect with no additional audit or queue job.

#### Legacy featured-content bookmarks

`KIT_ROUTE_ADMIN=true` selects Kit for literal `GET` and `HEAD` requests to
`/admin/featured-contents`, `/admin/featured-contents/create` and
`/admin/featured-contents/:id/edit` on canonical staging and HTTP loopback. The
apex and isolated cutover origins also require `KIT_ROUTE_EMBER_PAGES=true`.
Both owners use the same moderator guard and redirect handlers. Clearing Admin
ownership sends the bookmarks to Hono. Encoded and malformed segments, trailing
slashes, Kit data requests and other methods also go to Hono.

### Admin queue preview

`KIT_ROUTE_ADMIN_QUEUE_PREVIEW=true` selects Kit for the exact queue preview GET
on canonical staging or HTTP loopback. With the binding absent or false, Hono
owns the request. HEAD, other methods, encoded paths, trailing slashes and Kit
data requests continue through Hono. The queue preview's separate staging-only
admission, moderator session, dedicated operator check and operational audit
apply under both owners. Admission requires both `APP_URL` and the request URL
origin to be canonical staging, so a loopback-owned request returns 404
`preview_disabled`. Keep the ownership binding unset in deployed Workers until
a separate qualification.

### Security disclosure endpoint

`KIT_ROUTE_SECURITY_TXT=true` admits trusted GET and HEAD on the literal
`/.well-known/security.txt`. Hono owns it by default and handles other methods,
host refusals, encoded paths, trailing slashes, and Kit data URLs. The response
uses the shared disclosure text, including a `Canonical` field from HTTPS
`APP_URL`, and keeps its one-hour public cache policy. It requires no database
or session access.

### Profile writes

`KIT_ROUTE_PROFILE_WRITES=true` admits PATCH and the default form POST on
`/members/:user`. The shared host and origin gates precede the body cap, then
the shared signed session, per-viewer throttle and owner checks. The native
POST retains the `_method=PATCH` form contract. GET and HEAD on `/members/:user`
stay on Hono. Leave the flag unset in deployed configuration until activation is
qualified.

### Retired members directory paths

`KIT_ROUTE_MEMBERS_NOT_FOUND=true` lets the Kit Worker return the shared branded
404 for trusted GET and HEAD on the literal `/members` and `/members/` paths.
It serves the same private, no-store error for each viewer, with only public
event suggestions on GET and an empty body on HEAD. The terminal response
bypasses Kit page loads, session reads and member-data admission. The directory
stays unmounted. Aliases, Kit data URLs, unsafe methods and `/members/:user`
retain their current routing and guards. Clearing the binding restores Hono's
404s. Keep it unset in deployed configuration until separately qualified.

### Search indexing endpoints

`KIT_ROUTE_SEO=true` selects GET and HEAD on `/robots.txt` and
`/sitemap_index.xml`. An unset or false binding, encoded or trailing-slash
aliases, Kit data URLs and other methods stay with Hono. Hono serves a 301
from `/sitemap.xml` to `/sitemap_index.xml`. The robots policy and sitemap index
use the configured `APP_URL` and keep the one-hour public cache policy. Robots
is database-free. The sitemap charges the shared public events-read budget
once and lists the static URLs plus the bounded, renderable published events.

With the catalog enabled, Kit lists the first 1,000 game URLs in the flat
sitemap. Robots also advertises `/sitemap_index.xml?catalog=index`, which
indexes numbered `catalog` queries of up to 1,000 eligible games each.
The directory at `/deals?view=games` links to the same games in pages of 100.

Before activating the binding, qualify the exact candidate through the
[production release gate](../CONTRIBUTING.md#production-release-gate). Verify
both endpoints return to Hono when the binding is cleared, accounting for
cached responses. Check delivery under the existing Tail Worker rules for the
two registered route labels as part of release verification.

### Static text and vanity redirects

`KIT_ROUTE_STATIC_TEXT=true` selects Kit for exact GET and HEAD requests to
`/llms.txt`, `/about.md`, `/faq.md`, `/rules.md`, `/privacy.md`, `/join.md`,
`/terms.md`, `/tools/crossplay-checker.md`, `/tools/timezone-planner.md`,
`/community`, `/discord`, and `/login`. Keep the binding unset in deployed
configurations until approval through the
[production release gate](../CONTRIBUTING.md#production-release-gate).
Clearing it returns the next uncached request to Hono. Encoded aliases,
trailing slashes, Kit data URLs, other methods, and event Markdown stay
with their existing owner.

Kit and Hono call the same Request/Response handlers for these twelve routes.
The shared Markdown responses retain their byte-derived validators, staging
noindex policy, and one-hour public cache. Vanity redirects stay private and
uncacheable, with the existing invite fallback and safe login destination.
The hosted installed Worker fixture exercises both owners without member data.

### Feed endpoints

`KIT_ROUTE_FEEDS=true` selects GET and HEAD on `/events.ics`, `/events.rss`
and `/events/<key>.ics`, plus the session-gated `/events.json` collection.
An absent or false binding leaves ownership with Hono.
The per-event route requires the literal mount and suffix with a single key
segment for its mounted endpoint. A separate GET and HEAD selector covers
raw multisegment paths and encoded mount or suffix aliases when Hono would
match the calendar handler. Both selectors retain Hono's parameter decoding.
Slash-containing keys use the branded 404. A valid alias retains the normal
calendar or canonical redirect response, including the redirect's query.
Trailing slashes, data requests and other methods retain their existing dispatch.

The shared handlers charge the `events-read` bucket before reading events.
Kit supplies the request ID, global response headers and completion log.
Within ICS and RSS, only a per-event draft resolves the signed session. The
handler checks moderator access before honoring validators and delivers
renewal cookies on GET and HEAD when the shared session reader rotates it.
The JSON collection runs a non-rotating session check before accepting a
validator. Its published event projection varies by Cookie and Accept and
successful responses use `private, no-cache`.

The hosted built-Worker fixture checks the compiled Kit manifest against the
mounted Hono inventory, then compares feed bytes, validators, success and
refusal headers, and shared budget charges across absent, off and on bindings.
It exercises trailing slashes, encoded and data URL variants, wrong methods,
an existing Kit page and the reserved `/version` read with loopback ops off. Per-event cases
cover published, cancelled, missing and draft rows with anonymous, member and
moderator requests.

Before activating the flag, qualify the exact candidate with staging feed and
rollback checks through the [production release gate](../CONTRIBUTING.md#production-release-gate).
Use all four feed paths to confirm that clearing the binding returns requests
to Hono. Account for the existing 300-second cache lifetime on ICS and RSS.
The ICS and RSS collections are public-cacheable and single-event downloads
are private-cacheable.

### Operational endpoints

Kit serves literal GET and HEAD `/up` and `/version` and literal POST
`/csp-reports`, `/__probe/alert`, `/__probe/voice-move` and
`/__probe/voice-move/session` on canonical staging with `KIT_ROUTE_OPS` unset or
exactly `true`. Set it to `false` to restore Hono on staging. HTTP loopback
requires `KIT_ROUTE_OPS=true`. The canonical
apex and isolated cutover origins require
`KIT_ROUTE_EMBER_PAGES=true`. The request origin must match `APP_URL`. Hono
handles other origins, methods, aliases and data requests. Both owners use
`no-store` and a request ID, and both send a bodyless HEAD on the read endpoints.
`/csp-reports` keeps its exact origin exemption and the shared bounded
processor, including sampling, scrubbed diagnostics and a bodyless 204 on
oversize or timeout. Cutover smoke checks the sink's 204, cache and renderer
on the candidate and the Hono fallback. `/__probe/alert` keeps the global host
and origin guards, followed by the staging QA gate, 4 KiB cap and shared throttle.
The queue must accept the job before the correlated synthetic request alert.
Cutover smoke checks the branded 404, no-store, cookie absence and renderer
without a QA token. `/version` returns
`sha` and `deployedAt` from the serving Worker's metadata. `/up` returns database,
migration and queue readiness with the serving Worker's version ID and commit
when available. The installed Worker compares valid, missing and invalid
version metadata, healthy readiness, a pending migration and a missing database
across both ownership modes.

Both voice probes require the separate staging enable flag, exact staging
origin and 4 KiB cap. The move checks the configured current member and shares
its throttle bucket with Hono. The session probe checks live, fresh membership
without a throttle, cookie renewal or Bot call. The installed Worker compares
refusals and receipts using synthetic inputs and an intercepted Bot transport.
Cutover smoke sends empty, unauthenticated POSTs and checks the JSON 404, cache
policy, cookie absence and renderer for both paths.

### Agent event ingress

`KIT_ROUTE_AGENT_EVENTS=true` selects Kit for exact POST `/api/agent-events`.
Other methods, aliases and Kit data URLs fall through to Hono. Both owners
share the ingress kill switch, byte cap, bearer grant admission, rate budgets,
and idempotency store. The installed Worker fixture checks draft creation,
replay across the flag change, refusals and zero outgoing dispatch.

The binding is unset in deployed configurations. Clearing it restores Hono on
the next request. Activation follows the
[production release gate](../CONTRIBUTING.md#production-release-gate).

### Event Markdown endpoints

`KIT_ROUTE_EVENT_MARKDOWN=true` selects GET and HEAD on `/events.md` and
the legacy `/e/:file{.+\.md}` suffix route. Literal single-segment URLs use
the mounted Kit endpoint. Hono-matched nested paths and encoded mount or suffix
aliases use the same Markdown handler with the original request.
Kit and Hono pass the request directly to the shared handler with their
validated request ID. The handler builds the Markdown and feed responses.
These reads use the same `events-read` budget as Hono and charge it before
canonical redirects and conditional requests. The collection lists upcoming
published rows. Detail reads are session-free, including the draft 403 for
moderators, the cancelled 410, the missing 404 and the past `noindex` response.

The Markdown endpoint takes precedence over the generic event page when both
are mounted. When the flag is off, Hono serves the suffix path even if the Kit
event page is enabled. Trailing slashes, Kit data URLs, other methods and
paths outside the suffix constraint keep their existing dispatch. The bare
`/e/.md` path follows the generic event page route.

Qualify the exact candidate through the [production release gate](../CONTRIBUTING.md#production-release-gate)
before activating the binding. Clearing it restores Hono. Cached successful
responses can remain fresh for five minutes.

### Event detail JSON, public event reads and OpenAPI

`KIT_ROUTE_EVENT_JSON=true` admits GET and HEAD on `/events/<key>`. The handler
keeps the non-rotating session check, private cache policy, the viewer's own
waitlist position and moderator-only draft visibility. `/events/past` and
per-event `.ics` keep their existing owners.

`KIT_ROUTE_PUBLIC_API=true` admits GET and HEAD on `/api/public/events`,
`/api/public/events/<key>`, `/api/public/community`, `/api/public/join` and
`/openapi.json`. The API reads share the existing session-free projections,
read budget and one-minute cache. OpenAPI uses `APP_URL`
and retains its one-hour public cache policy. Unknown paths in the public API
namespace still use Hono's JSON fallback.

For both families, encoded aliases, trailing slashes, data URLs and other
methods stay with Hono. The hosted installed-Worker fixture compares the JSON
registrations with the API-4 inventory and checks response and ownership parity
with the bindings unset, `false` and `true`. Keep the bindings unset in deployed
configuration until separately qualified through the
[production release gate](../CONTRIBUTING.md#production-release-gate).

### Inbound machine endpoints (API-9)

Hono serves both machine routes by default. The
[`apiFamilies` selector](../src/route-ownership.ts) admits ownership separately
for each family:

| Follow-on | Exact method and pathname | Kit ownership setting |
| --- | --- | --- |
| [MCP transport](https://github.com/TogetherWeOwn/two-web-next/pull/2783) | `POST /mcp`, `OPTIONS /mcp` | `KIT_ROUTE_MCP` |
| Agent event ingress | `POST /api/agent-events` | Separate ingress ownership binding |

Keep both settings off by default. Only the literal string `true` on the
family's binding can admit its listed pairs. The original pathname must match
the mounted `+server` route ID. Other methods, including GET and HEAD, encoded
aliases, trailing slashes, Kit data requests and conflicting claims fall
through to Hono. Clearing one binding restores Hono for that family. The
ingress ownership switch is independent of the existing `AGENT_EVENTS_ENABLED`
service gate. `reads: "public"` lets the shared route handler own admission
without running the Kit browser-session bridge.

- Both owners call the shared MCP transport and agent ingress handlers. Preserve the
  trusted host check, exact POST origin exemptions and MCP's own Origin
  policy. MCP is stateless and session-free. Its OPTIONS preflight spends no
  read budget and opens no database. Ingress uses its scoped machine bearer,
  grant checks, rate limits and idempotency independently of browser cookies.
  See the [MCP transport](../src/mcp/routes.ts) and [ingress contract](agent-events.md).
- Preserve the shared 32 KiB POST cap for both advertised and actual streamed
  bytes before parsing, budget charges or side effects. Keep 413 on overflow
  and 400 on a failed upload read. MCP spends the shared public-read budget
  once before JSON parsing and batch rejection. MCP upload refusals use
  JSON-RPC. Ingress upload refusals occur before ingress admission and use the
  generic API JSON shapes, `{ error: "bad_request", message }` for 400 and
  `{ reason: "payload_too_large", message, request_id }` for 413. Admitted
  requests keep their route-native responses, including MCP SSE and the agent
  ingress JSON refusal envelope. Preserve media types, cache policy,
  `Retry-After` and correlation IDs for each branch. See the
  [upload response builders](../src/error-responses.tsx) and
  [machine error contracts](machine-errors.md).
- Correlate diagnostics by registered route, method, status, validated or minted
  request ID and sanitized error class. Preserve the ingress shield's bounded
  counters and keep ordinary client refusals out of paging. Exclude bearer
  values, cookies, URLs and query strings, payloads, raw errors and member
  data from logs and evidence. See the [request logger](../src/request-log.ts)
  and [alert formatter](../src/alerts.ts).
- Pass the incoming `request.signal` to downstream operations that support
  cancellation. Give held work a deadline and release readers, timers and
  listeners on completion or abort. Use `waitUntil` for bounded cleanup such as
  closing an ingress-owned SQL client. The injected fixture client has its own
  lifecycle. A stream reader cancel and an incoming HTTP disconnect require
  separate evidence. The tracked Worker configs use **2026-09-29** with no
  `enable_request_signal` opt-in. Cloudflare enables it by default from
  **2026-11-17** unless `disable_request_signal` is set. The direct loopback
  fixture explicitly opts in at the earlier date. Verify the exact candidate's
  effective flags and disconnect behavior before any family flip. See
  [ADR 0002](adr/0002-api-migration-amendment.md#technical-decisions).

The [Hono fetch baseline](https://github.com/TogetherWeOwn/two-web-next/pull/2645)
covers MCP handshake, input and result bounds, and ingress create/update,
refusal and replay. The installed Kit Worker fixtures exercise Hono-owned
machine routes at this baseline. The [streaming fixture](../ci/fixtures/kit-machine-parity.mjs)
checks synthetic ingress JSON, one complete MCP SSE frame through EOF, and
reader cancellation. The [disconnect fixture](../ci/fixtures/kit-machine-disconnect.mjs)
resets a real loopback socket during a held read. The fixture wrapper listens
to `request.signal` directly and observes incoming abort, fake-read settlement
and the wrapper's `waitUntil` cleanup. The MCP follow-on runs these fixtures
with Kit selected and with Hono fallback, checking renderer ownership, session
independence, refusals, the shared read bucket and SSE completion and
cancellation. The TCP reset covers both ownership modes with request signals
enabled on the direct loopback listener.

Each follow-on must extend installed-Worker evidence on its exact head. Check
unset, off and on settings, Hono fallback for unlisted pairs, unchanged
admission and error branches, MCP stream and disconnect cleanup, and ingress
refusal and replay across ownership changes. Use synthetic credentials and
rows, intercept outbound fetch and queue calls, and assert zero real sends.
Keep transport and ingress fixture results independently attributable.

Before integrating either family in the live shared dispatcher or flipping a
production binding, refresh and revalidate the post-Ember inventory, route map
and pure-Hono golden evidence. Before enabling MCP in production, prove
downstream abort by having a held operation observe the signal it receives
through the handler.
Before an ingress flip, inventory the effective database bindings and prove
the dedicated `AGENT_DB` connection path or its nullish fallback as specified
in ADR 0002. Production family admission follows M0, including the Kit Worker's
48-hour acceptance, and requires release-log confirmation of the cited live
page sources, exact-candidate parity and Actions evidence, applicable Security
then QA reviews, and the [production release gate](../CONTRIBUTING.md#production-release-gate).

## Offline retirement guard

The Kit archive parity job sets `KIT_RETIREMENT_GUARD=report` and requires the
build's report. It lists Hono dependencies in the emitted SSR graph and legacy
method/path pairs without native Kit coverage. The check reuses the mounted
inventory, proposed targets, and synthetic parity samples, including multisegment paths.
The installed Worker fixture checks hook-dispatched legacy ICS paths. The
static check still lists them when they lack a mounted Kit endpoint.
The `unownedByFamily` field groups the same findings by the route map's family
and exact legacy method, including `ALL` for wildcard method fallbacks. Entries
without a family, including page cutover rows, appear under `unresolved`.

`honoRemoval` links SSR `chunks` to Kit `entrypoints` and exact `units` with
route-map registrations and owners. Page units include their `+page.server.ts`
companions. API-10 covers the global Hono fallback and the hook's bridge import.
`lazyChunks` lists dynamic targets, importers and Hono-bearing static dependencies.
`unownedImporters` names Kit sources without a mapped unit. Paths without a Kit
entrypoint are `unowned`. Check shared exports and route parity before removal.

With locked dependencies installed, run `KIT_RETIREMENT_GUARD=strict npm run build --prefix web`
to fail before generating new adapter output when either blocker remains.
An ordinary build calls the stock adapter. The source baseline has 99 endpoints
and 11 method fallbacks. Six middleware registrations, matcher behavior, assets,
content negotiation and error handling need separate built-Worker parity evidence.

The [installed Worker admin fixture](../ci/fixtures/kit-admin-serving.mjs) compares
direct Hono with the installed Kit Worker on loopback, with `KIT_ROUTE_ADMIN`
on and off. It checks the static create form, the seeded edit form and the
exact `/admin/events/create` redirect. It verifies moderator admission,
guest recovery with the original query, the query-free 301, bodyless HEAD
and GET renewal. It also checks the POST controller and trailing-slash,
data suffix, percent-encoded, malformed and case-variant paths.

For `POST /admin/events/:key/publish`, the fixture also compares direct Hono,
installed Kit ownership and installed Hono fallback. It reads the rendered
editor and review forms and checks direct POSTs, guest and expired recovery,
the action cap before throttle, editor and review redirects and the 422
editor document. The queue stub reads the committed event and the moderator's
audit receipt through a separate database connection when it receives the
job. The installed browser fixture submits the editor form with JavaScript
disabled and captures both renderers at desktop and mobile widths.

The same fixture covers `POST /admin/events/:key/cancel` across those three
owners. It submits native editor and list forms and sends direct requests. It
checks guest and expired-session recovery, the 4 KiB action boundary and
transition refusals. The queue reads the committed cancellation and audit
receipt. The fixture releases the trapped job lease before replay so a second
dispatch could not be hidden. The browser fixture submits stale forms without
JavaScript and captures both refusal states at desktop and mobile widths.

For `POST /admin/events/:key/duplicate`, the installed fixture submits the
rendered editor form and direct JSON POSTs across all three owners. It checks
guest and expired-session recovery, the action cap and throttle spend, and one
new draft and audit per accepted request with zero outbound dispatch. The
browser fixture submits the native form with JavaScript disabled and captures
the 422 recovery document at desktop and mobile widths.

The [RSVP controls fixture](../ci/fixtures/kit-admin-rsvp-controls.mjs) submits
rendered editor and list forms and direct JSON POSTs across the same three
owners. It checks expired-session recovery, the exact action cap, transition
refusals and replay after job settlement. At queue handoff a separate database
connection verifies the committed event flag, audit and FIFO promotion.

The installed Worker checks the `/admin/events/:key/edit` bookmark with
`KIT_ROUTE_ADMIN` on and off and against direct Hono. It verifies moderator
admission, query dropping, bodyless HEAD and GET renewal, then follows the
redirect to the seeded Kit edit form. Encoded paths, trailing slashes, data
requests and methods other than GET and HEAD still go to Hono.

For API-5, the fallback fixture compares the disabled Hono queue preview guard
with Hono's earlier source-evidence handler. The two JSON refusals identify
which branch answered before the moderator gate.

The installed Worker compares native queue preview with direct Hono using
synthetic sessions and a disposable database. It checks the exact owner,
default-off fallback, admission and refusal responses, one operational audit
receipt per successful preview, and refusal when the audit insert fails.

The separate [installed source-evidence fixture](../ci/fixtures/kit-source-evidence.mjs)
adds the native comparison for `/admin/queue/source-evidence/:id`, with direct
Hono as the reference in both ownership modes.
`KIT_ROUTE_ADMIN_SOURCE_EVIDENCE=true` selects Kit for the literal path with
one unencoded incident segment. GET and HEAD keep the verifier's separate
staging origin, bearer, incident and expiry checks ahead of any moderator or
preview admission. POST, PUT, PATCH, DELETE and OPTIONS keep their existing
origin and body checks and method refusal. Encoded paths use Hono.

The remaining middleware registrations and named matcher targets still need
installed Worker evidence.

Retirement follows the [all-off cutover and Hono undo](kit-cutover-release.md),
M0 and production parity for every live page and API family. Record each
registration's disposition and every cutover's post-release watch. Recheck the
full installed candidate, including the adapter and jobs, for Hono dependencies.
Measure bundle size and cold start again, then qualify the exact retirement
candidate and rollback through the [production release gate](../CONTRIBUTING.md#production-release-gate).
