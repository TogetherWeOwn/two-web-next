# ADR 0001: SvelteKit with Svelte 5 is the single page renderer

- Status: accepted (owner direction, 2026-11-04)
- Recorded: 2026-11-06
- Amended: 2026-12-24. The owner replaced every calendar wait with evidence
  from production, and asked for the Hono pages to be removed.
- Updated 2026-12-25 after the page cutover and the production census.
- Deciders: the project owner (direction); the Engineering Lead (record and
  technical boundaries)

## Context

The site began as a Hono Worker that rendered JSX pages. The SvelteKit app in
[`web/`](../../web/) replaced it one page family at a time. For seven weeks
both renderers answered production requests, and route flags chose between
them. On 2026-12-24 a check of 213 production requests found 92 HTML answers
that still came from Hono. They included error pages, content pages, page
fragments and every request that did not look like a browser navigation.

## Decision

1. SvelteKit with Svelte 5 is the only page renderer for this site. There are
   no permanent Hono/Kit page twins.
2. A page belongs to SvelteKit for every client and for both GET and HEAD. No
   flag, origin or request header chooses a renderer for a page.
3. A handler that must answer with a page of its own (a refusal, an error, a
   rejected form) asks SvelteKit for that page. It keeps its own status,
   headers and cookies. See [Pages that handlers return](#pages-that-handlers-return).
4. The non-page contracts (sign-in, writes, JSON, feeds, health, SEO files and
   redirects) move to SvelteKit endpoints after the pages. The `hono`
   dependency is removed last.
5. Content routes stay server-rendered with `csr = false`. Interactive widgets
   use explicit, budgeted enhancement. Native forms and every no-JavaScript
   journey stay supported.

## How a Hono handler is removed

Evidence decides, not a date.

1. SvelteKit serves the family in production for every method and client that
   uses it. HEAD requests and clients that are not browsers count.
2. The real behavior has been checked in production, not only in tests.
   [`ci/renderer-census.mjs`](../../ci/renderer-census.mjs) reports which
   renderer answers each public route. Signed-in and moderator behavior needs
   its own check.
3. Before a release that deletes Hono code, record the production Worker
   version that is known to be good, and confirm that it can still be rolled
   back to. After the deletion, the rollback is that whole version.
4. Sign-in, sessions and writes always take four separate steps: move, release,
   check in production, delete.

If only time would reveal a concrete fault, name the fault and its evidence in
the pull request, and wait for that. There is no general waiting period.

## Page families

SvelteKit renders every GET and HEAD in this table. `ROUTE_MANIFEST` in
[`src/route-ownership.ts`](../../src/route-ownership.ts) lists the same routes
with the member data that each one reads.

| Family | Routes |
| --- | --- |
| Home | `/` |
| Events | `/events`, `/events/past`, `/e/:key` |
| Join and recovery | `/join`, `/auth/recover` |
| Profiles | `/profile`, `/members/:user` |
| Member board | `/leaderboards/members` |
| Hot zones | `/hotzones`, `/hotzones/:signal` |
| Content | `/about`, `/faq`, `/rules`, `/privacy`, `/terms` |
| Tools | `/tools/game-picker`, `/tools/crossplay-checker`, `/tools/timezone-planner` |
| Games and deals | `/games`, `/games/:slug`, `/deals` |
| Admin | `/admin`, `/admin/activity-log`, `/admin/events`, `/admin/events/new`, `/admin/events/:key`, `/admin/featured`, `/admin/featured/new`, `/admin/featured/:id`, `/admin/join-attempts`, `/admin/join-attempts/:id` |
| Errors | every 400, 403, 404, 410, 413, 415, 422, 429, 500 and 503 page |

Every answer in the table is Svelte markup: the 400, 409 and 422 answers of a
form, the operator page at `/admin/ops-overrides`, and the page fragments that
carry `x-two-island`.

Local Wrangler uses the built SvelteKit adapter in [src/worker.ts](../../src/worker.ts).
It retains the local queue and scheduled handlers. There is no JSX page
renderer or local page switch. The remaining endpoint handlers can request
a Svelte response from the same internal route as the deployed Worker.

### Cutover evidence

[Deployment 51690289600](https://github.com/TogetherWeOwn/two-web-next/actions/runs/51690289600)
finished at 00:04 UTC on 2026-12-25. The production version endpoint reported
`7d3ba9a5c573aa0f15043f67b7db3afe8be0f571`. Of 213 responses, 106 contained
Svelte markup, 22 were bodyless with a Kit marker, and 81 were non-HTML.
Three HEAD 404s lacked a marker. Their GETs returned Svelte. The malformed
path `/%E0%A4%A` returned Cloudflare's own 400 before reaching the site.

On disposable databases, the built Worker before and after deletion agreed
on all 213 statuses and redirects. Unknown hot-zone responses gained a Kit
marker. A further 185 requests covered member, moderator, nonmember and guest
access, form refusals, HEAD and fragments. The two builds agreed on status,
response type, cookie names, audit routes and redirect destinations.

## Pages that handlers return

[`src/site-page.ts`](../../src/site-page.ts) names the pages that a handler can
return. SvelteKit registers the renderer in
[`web/src/hooks.server.ts`](../../web/src/hooks.server.ts). It renders each page
through an internal route under `web/src/routes/__site/`, so the page gets the
same document, styles and layout as any other. A visitor who requests
`/__site/*` directly gets the ordinary 404.

## Non-page contracts

The [server hook](../../web/src/hooks.server.ts) owns dispatch. The table
lists the contracts, including those already on Kit. Where a family still
has a `KIT_ROUTE_*` setting, the deployed value can differ from the checked-in
default. See [configuration](../config.md).

| Family | Routes | Methods |
| --- | --- | --- |
| Sign-in and session | `/auth/discord`, `/auth/discord/redirect`, `/auth/discord/callback`, `/join/discord`, `/join/callback`, `/auth/status`, `/logout`, `/logout/everywhere`, `/auth/qa/:identity` (staging) | GET; POST for `/logout*` and `/auth/qa/*` |
| Event writes | `/events`, `/events/:key`, `/events/:key/{publish,cancel,rsvp-pause,rsvp-reopen,duplicate}` | POST; PATCH for `/events/:key` |
| RSVP | `/events/:key/rsvp`, `/e/:key/rsvp` | PUT, DELETE; POST for `/e/:key/rsvp` |
| Profile writes | `/members/:user` | PATCH, POST |
| Admin forms | `/admin/events*`, `/admin/featured*` | POST |
| Affiliate programs | `/admin/affiliate-programs`, `/admin/affiliate-programs/:store` | GET on the collection, PATCH on a store |
| Admin operations | `/admin/ops-overrides`, `/admin/queue/source-evidence/:id`, `/admin/queue/failed/:id/{preview,redispatch}` | GET; POST for redispatch |
| Redirects | `/login`, `/discord`, `/community`, `/admin/events/create`, `/admin/events/:key/edit`, `/admin/featured-contents*` | GET |
| Event JSON and feeds | `/events.json`, `/events/:key`, `/events.rss`, `/events.ics`, `/events/:file.ics` | GET |
| Public API | `/api/public/*`, `/openapi.json` | GET |
| Text for machines | `/llms.txt`, `/*.md`, `/e/:file.md` | GET |
| MCP and agents | `/mcp`, `/api/agent-events` | POST; OPTIONS for `/mcp` |
| Operations and SEO | `/up`, `/version`, `/csp-reports`, `/__probe/*`, `/robots.txt`, `/sitemap.xml`, `/sitemap_index.xml`, `/.well-known/security.txt` | GET; POST for `/csp-reports` and `/__probe/*` |

### Endpoint migration order

Kit handles admin form and affiliate writes, including encoded aliases.
Profile aliases follow `KIT_ROUTE_PROFILE_WRITES`. Restoring the previous
admin write dispatch requires a revert. Kit handles ops overrides, queue
operations and their aliases and refusals. The queue switches also cover
aliases. Ops overrides require a revert. Kit handles health, version, CSP reports
and probes, including encoded aliases. Restoring their dispatch requires a
revert. The MCP and agent event switches cover aliases as well as literal
paths. Kit passes the original URL to the MCP transport, which still
requires a literal `/mcp`. Keep the Hono router for explicit rollbacks and
the dependency for shared middleware and handlers.
On 2026-12-25 production
also marked the Discord sign-in and join redirects, auth status, robots,
sitemap index and `/llms.txt` as Kit. Check the shared auth selector on the
callback and sign-out journeys before deleting their fallback.

1. Static Markdown, the three vanity redirects and `/.well-known/security.txt`
   default to Kit. Verify the serving marker and cache headers in production.
   The edge still redirects `/sitemap.xml` to the sitemap index.
2. Kit is the default for feeds (including per-event calendars and
   `/events.json`), single-event JSON, the public API, OpenAPI and event
   Markdown. Each family keeps its own explicit `false` rollback setting.
   Verify draft visibility, HEAD, conditional reads and cache validators in
   production before removing those handlers.
3. Kit handles robots, the sitemap index and its origin redirect, read-only MCP,
   queue preview and source evidence by default. Each has a rollback setting
   in [configuration](../config.md). Preview and verification stay restricted
   to staging. Kit also handles agent ingestion and redispatch by default.
   Their enablement gates are independent of routing. Check idempotent replay
   and audit-before-send on staging before deleting the fallback handlers.
4. Kit handles Discord login, Join OAuth, status and logout by default. QA
   login stays disabled outside staging. Verify session renewal and revocation
   across rollback. Profile POST and PATCH use Kit by default. Check rejected
   drafts, persistence and owner-only access before removing the fallback.
   RSVP uses Kit by default. Check waitlist position and duplicate submits
   across rollback for both native and JSON requests.
   Kit also handles moderator event creation, editing and transitions by
   default. Validate audit records, queue effects and origin checks before
   removing the legacy handlers.
5. Remove the remaining middleware and catch-all after the path and method
   inventory has no gaps. Replace remaining Hono context and cookie helpers,
   then remove the dependency in its own change.

## Consequences

- New page work goes into `web/` only.
- Hono stays a runtime dependency until the non-page contracts have moved. The
  catch-all `web/src/routes/[...path]/+server.ts` is the fallback for them.
- A flag can no longer send a page back to Hono. The rollback for a page is
  the previous Worker version.
- Local accessibility and Lighthouse fixtures exercise Kit with isolated
  data. The renderer census distinguishes HTML bodies from HEAD metadata.

## Checks for each slice

When an existing repository gate is stricter, that gate wins. No score floor,
byte or time budget, assertion, reviewer, no-JavaScript check or security check
is weakened.

| Risk | Evidence |
| --- | --- |
| Something other than Svelte renders the page | The `x-two-renderer: kit` header proves ownership only. Svelte markup in the body proves the renderer. |
| Client or Worker weight grows | The route stays inside [`ci/budgets/`](../../ci/budgets/) and the [performance budgets](../performance-budgets.md). A content page ships no framework JavaScript. |
| Performance regresses | Lab LCP is 2.0 s or less, and CLS and TBT stay inside the configured gates, with the raw reports attached. |
| Forms or navigation weaken security | CSRF, origin, session, cache, throttle and CSP behavior is unchanged on the built Worker. There is no `unsafe-inline` or `unsafe-eval`. |
| A form or a page needs JavaScript | Native forms, redirects and the signed-out, expired, error and rate-limit states run with JavaScript disabled. |
| Accessibility or visuals regress | The accessibility and quality gates pass. Desktop (1280×800) and mobile (390×844) screenshots are captured and opened. |

## Basis

The decision rests on the owner's direction and the architecture, not on a
completed comparison. The planned trial against Astro was not run, so nothing
here shows that Astro would have lost. The Hyperdrive probe in
[`spike/`](../../spike/hyperdrive-semantics/findings.md) checked locking and GIN
semantics. It did not compare renderers.
