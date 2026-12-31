# Architecture overview

The Together We Own website: SvelteKit on Cloudflare Workers, TypeScript,
Drizzle + Postgres, server-rendered HTML with plain JavaScript islands.
This page says how a request flows through the Worker, where background work
runs, who owns which tables, and what each directory is. For setup and daily
commands see the [README](../README.md); for every binding and secret see
the [configuration reference](./config.md); for deploy, rollback and outages
see the [runbook](./runbook.md).

## 1. Request path: Worker entry to routes to the database

Read from: [src/worker.ts](../src/worker.ts),
[src/http/session.ts](../src/http/session.ts), [src/db/](../src/db/).

The Worker serves SvelteKit through its Cloudflare adapter. The local
entry also wires queue and scheduled events to [the jobs handlers](../src/jobs/worker.ts).
The [server hook](../web/src/hooks.server.ts) consults the
[route manifest](../src/route-ownership.ts). Svelte renders the pages and
HTML error and refusal responses. Kit handles public misses, including
unknown public API paths, and checks the host before looking up assets.
Kit checks the session and role on protected misses and old bookmarks.
Kit also handles probes, CSP reports, MCP and agent events. To roll back any endpoint,
restore the [recorded Worker version](runbook.md#worker-rollback).

The Worker passes requests to the Kit adapter. The hook checks host and origin,
assigns a request ID and observes the final status. Each endpoint applies its
own body limits, admission checks and throttles. The Worker facade protects
responses that the adapter returns before the hook runs. The routing guard in
[make lint](../Makefile) rejects imports of the retired framework and dependency
entries in the manifests and lockfiles.

There is no global database pool. Each request builds a short-lived client
from `databaseUrl(c.env)` with `databaseOptions`
([src/http/session.ts](../src/http/session.ts) `storeForEnv`,
[src/http/login-session.ts](../src/http/login-session.ts) `rosterSqlFor`): sessions and
the roster through `src/sessions.ts` and `src/db/roster.ts`, page reads
through [src/db/](../src/db/). Without a configured database the app fails
closed to guest sessions and unavailable DB features rather than crashing.

### Agent ingress boundaries

The Kit endpoint enforces the upload cap before calling
[route.ts](../src/agent-events/route.ts) with the request, HTTP request ID,
bindings and Worker lifetime callback. The ownership hook selects Kit for the
literal `POST /api/agent-events` and handles method refusals.

[src/agent-events/service.ts](../src/agent-events/service.ts) is the public
re-export barrel; its numbered check-order header remains authoritative.
[ingress.ts](../src/agent-events/ingress.ts) orchestrates admission and the
operation transaction. [shield.ts](../src/agent-events/shield.ts) admits the
hit before body processing, [grants.ts](../src/agent-events/grants.ts) checks
credentials and live grant admission, [idempotency.ts](../src/agent-events/idempotency.ts)
answers replays, and [rate-limit.ts](../src/agent-events/rate-limit.ts)
applies the inner budgets. [dispatch.ts](../src/agent-events/dispatch.ts)
executes the five operations under the existing locks; write-back runs only
after commit. [audit.ts](../src/agent-events/audit.ts) writes receipts,
[payload.ts](../src/agent-events/payload.ts) owns hashing and field validation,
and [types.ts](../src/agent-events/types.ts) holds shared types and defaults.
The split introduces no separate coordination store or new admission policy.

## 2. Configuration and secrets

Read from: [src/env.ts](../src/env.ts), [wrangler.jsonc](../wrangler.jsonc),
[docs/config.md](./config.md).

This section names no binding values on purpose. The full inventory — every
`Env`/`JobsEnv` key, its kind, its environments, its default, and what breaks
when it is missing — is the machine-checked table in the
[configuration reference](./config.md), generated from
[src/env.ts](../src/env.ts) and [wrangler.jsonc](../wrangler.jsonc) and
checked by `ci/check-config-docs.mjs` (run via `npm run config:check`).
Secrets are set with `wrangler secret put` and never live in the repo; only
secret **names** appear in docs. The three readiness secrets are
`SESSION_SECRET`, `DISCORD_CLIENT_SECRET`, and `DISCORD_BOT_TOKEN`: when any
is absent or empty, `GET /up` answers 503, and a `SESSION_SECRET` under 32
characters or with leading/trailing whitespace answers 503 as well
(`config: "weak"`; see the [configuration reference](./config.md)).

## 3. Queue and cron path

Read from: [src/jobs-worker.ts](../src/jobs-worker.ts),
[src/jobs/worker.ts](../src/jobs/worker.ts),
[src/jobs/constants.ts](../src/jobs/constants.ts),
[src/jobs/](../src/jobs/), [wrangler.jsonc](../wrangler.jsonc),
[wrangler.jobs.jsonc](../wrangler.jobs.jsonc).

Two queues, declared in both [wrangler.jsonc](../wrangler.jsonc) (producers)
and [wrangler.jobs.jsonc](../wrangler.jobs.jsonc) (producers + consumers):
`two-sync-event` bound as `SYNC_EVENT_QUEUE` and `two-internal-action` bound
as `INTERNAL_ACTION_QUEUE`, each with a consumer backstop (`max_retries 10`).
The web Worker produces (event writes enqueue a sync message; the alert
probe sends to the internal-action queue) with the same
`handleQueue`/`handleScheduled` handlers that the jobs-only entry
([src/jobs-worker.ts](../src/jobs-worker.ts)) exports. The jobs Worker
(`two-web-jobs`, [wrangler.jobs.jsonc](../wrangler.jobs.jsonc)) owns both
staging consumers and both crons after the handoff; a queue has exactly one
consumer. The handoff sequence, secrets and rollback are in
[jobs-handoff.md](./jobs-handoff.md). Production mirrors the split:
(`two-web-jobs-production`, `env.production` in the same file) owns both
production consumers and both production crons after the one-time transfer,
and the web production env only produces; see
[production-jobs-handoff.md](./production-jobs-handoff.md).

Cron triggers in [wrangler.jobs.jsonc](../wrangler.jobs.jsonc) are
`*/10 * * * *` and `0 0 * * *`, pinned to `RECONCILE_CRON` and `PRUNE_CRON` in
[src/jobs/constants.ts](../src/jobs/constants.ts): every-ten-minutes event
reconciliation and daily model-table pruning, dispatched through
[src/jobs/worker.ts](../src/jobs/worker.ts). Reconciliation also syncs one page
of opted-in Steam accounts due each UTC day. The web Worker runs no cron.
Per-call internals of the reconcile and prune implementations were not
line-verified for this page; read [src/jobs/](../src/jobs/) for the consumer,
retry, ledger, redrive, and replay modules. Missing bot configuration makes
bot calls fail as terminal, alerting job failures, never silent success.

## 4. Tail Worker

Read from: [tail/worker.ts](../tail/worker.ts),
[tail/wrangler.jsonc](../tail/wrangler.jsonc),
[wrangler.jsonc](../wrangler.jsonc),
[wrangler.jobs.jsonc](../wrangler.jobs.jsonc).

The Tail Worker in [tail/](../tail/) is the pager and uptime prober. It has
no public route, no database, and no queues of its own. It tails only the
exact app script names `two-web-next`, `two-web-next-production`,
`two-web-jobs` and `two-web-jobs-production`
([tail/worker.ts](../tail/worker.ts), `APP_SCRIPT_NAMES`), wired via
`tail_consumers` in [wrangler.jsonc](../wrangler.jsonc) and
[wrangler.jobs.jsonc](../wrangler.jobs.jsonc). It accepts only
allowlisted log lines — `error.alert` on registered routes and
`queue.failing` for known job names — and posts a small allowlisted JSON
summary to the optional ops webhook, muted per isolate for five minutes.
It also counts every trace outcome in an `AlertAggregator` Durable Object
and pages a release-tagged `error.spike` on an aggregate 5xx/error-rate or
crash spike. Its cron (`* * * * *` in [tail/wrangler.jsonc](../tail/wrangler.jsonc))
probes the app's `/up` twice per run and pages `uptime.down` only when both
probes fail and health has stayed red for over two minutes.

## 5. Data ownership: web-owned tables versus bot-owned views

Read from: [src/db/schema.ts](../src/db/schema.ts),
[src/db/admin-schema.ts](../src/db/admin-schema.ts),
[src/sessions.ts](../src/sessions.ts),
[src/oauth-journeys.ts](../src/oauth-journeys.ts),
[docs/web-v1-contract.md](./web-v1-contract.md).

The web owns and migrates its own tables. In
[src/db/schema.ts](../src/db/schema.ts): `users`, `discord_event_snapshots`,
`join_attempts`, `web_throttle_hits`, `agent_event_grants`,
`agent_event_idempotency_keys`, `agent_event_audits`, `agent_event_hits`,
`profiles`, `job_unique_locks`, `queue_jobs`, `queue_failed_jobs`. In
[src/db/admin-schema.ts](../src/db/admin-schema.ts): `events`,
`eventSyncAttempts`, `featuredContents`, `memberDataAccessLogs`,
`activityLog`, `rsvps`, `eventSearchLogs`. Sessions live in `web_sessions`
and OAuth journey records in `web_oauth_journeys`
([src/sessions.ts](../src/sessions.ts),
[src/oauth-journeys.ts](../src/oauth-journeys.ts)).

The web does **not** own the bot's tables. Homepage counts and ranks come
from the bot-owned read-only views `web_v1.live_counts` and
`web_v1.rank_counts`, consumed frozen-column-only per the
[web-v1 contract](./web-v1-contract.md): single-row live counts with a
10-minute absolute freshness rule and a 60-second cache, ranks ordered by
`rank_order`, failures degrading to hidden counts rather than errors. The
web never migrates bot tables or queries member-level bot data.

### Live Discord data

The bot posts its whole picture of the server to
`POST /internal/discord-live/v1/ingest` after each change and at least every
10 seconds: who is in which voice room, who may see each room, member, online
and rank counts, and Discord's scheduled events. Each post replaces the last
one, so the next post repairs a missed one.

One Durable Object, [`LiveHub`](../src/discord-live/hub.ts), checks the
signature and keeps the newest picture in memory, never in storage. A page
reads it through [`readLive`](../src/discord-live/reader.ts), which returns
only what that viewer may know. The hub also holds one WebSocket per open page
and sends it a new revision when that viewer's part changes. The browser script
[`live.js`](../assets/islands/live.js) then fetches the same page again and
updates its `data-live` parts, so the server alone decides what each person
sees. RSVP and event writes on the site send a new revision the same way.
Visitors have no session for `/events.json`, so an event page fetched without
one also carries its going count for the script to show. An event page refreshes
at most every 8 seconds, because its reads count toward the
[60 a minute](event-read-admission.md) that one address may make.
The hub accepts 2,000 sockets in all and 50 from one
[client address](throttling.md#address-selection). A page it refuses checks for
itself every 15 to 30 seconds instead.

To make a page live: call `readLive` before the page's other reads, return
`live: livePage(live)` from its load, render `<LiveFeed live={data.live} />`,
and give each changing part its own `data-live` name. Leave script-driven
controls outside those parts.

Data older than 30 seconds shows its age, after 2 minutes the page calls it
frozen, and after 10 minutes the page says it has none. A restarted hub starts
empty and recovers with the bot's next post.

## 6. Auth and sessions

Read from: [src/sessions.ts](../src/sessions.ts),
[src/session-cookie.ts](../src/session-cookie.ts),
[src/session-revocation.ts](../src/session-revocation.ts),
[bin/revoke-sessions.mjs](../bin/revoke-sessions.mjs),
[src/discord.ts](../src/discord.ts), [src/oauth-journeys.ts](../src/oauth-journeys.ts),
[src/auth-status.ts](../src/auth-status.ts), [src/roles.ts](../src/roles.ts),
[src/qa.ts](../src/qa.ts), [src/http/session.ts](../src/http/session.ts).

Sign-in is Discord OAuth2 with the `identify` and `guilds.join` scopes
([src/discord.ts](../src/discord.ts)); the access token is used for the join
request and never stored. The session cookie (`__Host-two_session`,
[src/session-cookie.ts](../src/session-cookie.ts)) carries
only a random `two_` token while the row in `web_sessions` carries identity,
member/moderator flags, and expiry ([src/sessions.ts](../src/sessions.ts),
[src/http/session.ts](../src/http/session.ts)); tokens are SHA-256 hashed at rest,
sessions have a 120-minute sliding window with rotation on authenticated reads
(`SESSION_TTL_SECONDS`) and an absolute 24-hour lineage cap
(`SESSION_ABSOLUTE_MAX_AGE_SECONDS`). Rotation preserves the original login's
`created_at`; a fresh login is required at the cap. Logout revokes the row;
sign-out-everywhere (`POST /logout/everywhere`) revokes every live row for the
acting member through the same hash-only sweep as fresh login, leaving other
members live. The Kit hook admits the exact logout POSTs, checking the host and origin before the endpoints run. The
[Kit response builders](../src/kit-sign-out.ts) enforce the action-body cap
before the shared logout throttle, then call the revocation and recovery handlers.
Operators can revoke
one member's active sessions with
[bin/revoke-sessions.mjs](../bin/revoke-sessions.mjs) (dry-run count by
default, `--apply` revokes), implemented in
[src/session-revocation.ts](../src/session-revocation.ts). OAuth state rides a
short-lived signed cookie plus a single-use hashed journey record
(`web_oauth_journeys`, 10-minute TTL)
([src/oauth-journeys.ts](../src/oauth-journeys.ts)); moderator status is
derived at login from Discord role-ID intersection, failing closed on a
blank allowlist or failed lookup ([src/roles.ts](../src/roles.ts)), and a
live privileged session re-derives its member/moderator flags from Discord
at most every five minutes before they authorize a request
([src/session-role-refresh.ts](../src/session-role-refresh.ts)) — only a
definitive Discord answer replaces the stored flags, so a Discord outage
never gates a signed-in session; the QA
seam ([src/qa.ts](../src/qa.ts)) works only on the exact staging `APP_URL`
with its configured token and otherwise answers 404. The SvelteKit QA POST
handler uses the [shared admission and issuance helpers](../src/auth/qa-login.ts)
after the hook checks the host and origin. The action body cap precedes the
shared QA throttle, and roster refresh precedes session issuance.

## 7. Companion trees and their status

Read from: [web/package.json](../web/package.json),
[web/src/hooks.server.ts](../web/src/hooks.server.ts),
[spike/hyperdrive-semantics/findings.md](../spike/hyperdrive-semantics/findings.md),
[e2e/fixtures.ts](../e2e/fixtures.ts), [e2e/worker.ts](../e2e/worker.ts),
[ci/check-config-docs.mjs](../ci/check-config-docs.mjs),
[bin/smoke.mjs](../bin/smoke.mjs), [bin/json-smoke.mjs](../bin/json-smoke.mjs).

- [web/](../web/) (`two-web-next-kit` in
  [web/package.json](../web/package.json)) is the SvelteKit app and the
  production Worker. It renders every page
  ([ADR 0001](adr/0001-sveltekit-page-renderer.md)). The hook
  ([web/src/hooks.server.ts](../web/src/hooks.server.ts)) matches the request
  against [src/route-ownership.ts](../src/route-ownership.ts).
  [The Kit handler for unmatched URLs](../src/kit-public-fallback.ts) handles encoded reads,
  moderator and profile write aliases, and public misses. The form handlers
  use [request state](../src/http/context.ts) built from Fetch requests and
  responses. [Signed cookies](../src/http/signed-cookie.ts) use Web Crypto. On paths such as `/admin/nope`, the
  [protected request handler](../src/http/protected-request.ts) checks
  roles before returning a private response. Queue aliases and
  misses use the same staging admission checks as the literal paths.
- [spike/](../spike/) holds the Hyperdrive-semantics probe only. Status:
  the live Hyperdrive-to-Neon staging run on 2026-10-01 passed 3/3 after an
  earlier pre-SQL refusal was fixed, per the "Live Hyperdrive → Neon staging
  result" section of [its findings](../spike/hyperdrive-semantics/findings.md).
- [e2e/](../e2e/) holds Playwright browser journeys. Offline-first:
  [fixtures](../e2e/fixtures.ts) block non-localhost traffic and the
  [stub worker](../e2e/worker.ts) fakes Discord OAuth; staging-guarded
  journeys run separately.
- [ci/](../ci/) holds build and deploy helpers and checks, for example the
  config-docs drift check in [ci/check-config-docs.mjs](../ci/check-config-docs.mjs).
  CI runs only what the Makefile and workflows call; the rest run through
  `package.json` scripts. Status: active.
- [bin/](../bin/) holds staging-only post-deploy probes such as the
  public-routes smoke ([bin/smoke.mjs](../bin/smoke.mjs)) and the QA session
  JSON smoke ([bin/json-smoke.mjs](../bin/json-smoke.mjs)). Status: active;
  never production test commands.

Not verified: production-environment behavior beyond the cited release
receipts (the `env.production` blocks are live configuration; this page
proves nothing about their runtime behavior — see
[production-jobs-handoff.md](./production-jobs-handoff.md) for the jobs
transfer evidence), any future SvelteKit cutover plan, and line-level
internals of
the reconcile/prune job implementations beyond the entry wiring cited above.

## 8. Module map

Areas group modules by what they do. `entry` is the Worker and app
composition; `http-guard` is global request middleware (security headers,
host, origin, banners, body limits, throttles); `auth` is sign-in, sessions,
and roles; `content` is public pages, SEO, privacy, featured content, and
static-asset policy; `join` is the join journey; `profiles` is member data;
`events`, `admin`, `agent-events`, `jobs`, `persistence`, `bot`, and
`frontend` follow their `src/` directories; `observability` is health,
alerts, logging, and probes. Every `src/` root file and directory appears
exactly once.

<!-- module-map:start -->
| Path | Area |
| --- | --- |
| `src/access-log.ts` | observability |
| `src/about-content.ts` | content |
| `src/about-edge-policy.ts` | content |
| `src/ai-friendly/` | content |
| `src/admin/` | admin |
| `src/admin-wayback.ts` | admin |
| `src/admission-diagnostics.ts` | observability |
| `src/agent-events/` | agent-events |
| `src/alert-probe-error.ts` | observability |
| `src/alert-probe.ts` | observability |
| `src/alerts.ts` | observability |
| `src/auth/` | auth |
| `src/auth-status.ts` | auth |
| `src/body-limit.ts` | http-guard |
| `src/bot/` | bot |
| `src/config-warn.ts` | observability |
| `src/content-edge.ts` | content |
| `src/counts.ts` | content |
| `src/crossplay.ts` | content |
| `src/css-dictionary.ts` | content |
| `src/deals-edge-policy.ts` | content |
| `src/csp-report-body.ts` | http-guard |
| `src/csp-report-uri.ts` | http-guard |
| `src/csp-reports.ts` | http-guard |
| `src/db/` | persistence |
| `src/discord-http.ts` | auth |
| `src/discord-live/` | bot |
| `src/discord-widget.ts` | join |
| `src/discord.ts` | auth |
| `src/ember-fallback-style.ts` | http-guard |
| `src/env.ts` | entry |
| `src/error-responses.ts` | entry |
| `src/errors.ts` | entry |
| `src/events-critical-css.ts` | events |
| `src/events/` | events |
| `src/exception-class.ts` | observability |
| `src/featured-eligibility.ts` | content |
| `src/featured-image.ts` | content |
| `src/featured-policy.ts` | content |
| `src/featured-status.ts` | content |
| `src/featured.ts` | content |
| `src/fixture-origin.ts` | http-guard |
| `src/freeze-banner.ts` | http-guard |
| `src/game-picker.ts` | content |
| `src/games/` | jobs |
| `src/render-clock-build.d.ts` | content |
| `src/render-clock.ts` | content |
| `src/headers.ts` | http-guard |
| `src/home-cache.ts` | content |
| `src/home-copy.ts` | content |
| `src/hotzones/` | events |
| `src/html-outcome.ts` | entry |
| `src/html-stream.ts` | http-guard |
| `src/http-date.ts` | http-guard |
| `src/http/` | observability |
| `src/image-policy.ts` | content |
| `src/invite-fallback.ts` | join |
| `src/invite.ts` | join |
| `src/json-refusal.ts` | http-guard |
| `src/islands/` | frontend |
| `src/jobs/` | jobs |
| `src/jobs-worker.ts` | jobs |
| `src/join/` | join |
| `src/join-notice.ts` | join |
| `src/kit-access-sink.ts` | profiles |
| `src/kit-auth-status.ts` | auth |
| `src/kit-csp-reports-fetch.ts` | http-guard |
| `src/kit-errors.ts` | entry |
| `src/kit-event-states.ts` | events |
| `src/kit-events.ts` | events |
| `src/kit-home-panels.ts` | content |
| `src/kit-hotzones.ts` | events |
| `src/kit-members.ts` | profiles |
| `src/kit-past-events.ts` | events |
| `src/kit-public-fallback.ts` | entry |
| `src/kit-restored-write.ts` | entry |
| `src/kit-security-txt-fetch.ts` | entry |
| `src/kit-security-txt-route.ts` | entry |
| `src/kit-seo-fetch.ts` | entry |
| `src/kit-seo-routes.ts` | entry |
| `src/kit-session.ts` | auth |
| `src/kit-sign-out.ts` | auth |
| `src/kit-staging-static.ts` | entry |
| `src/kit-adapter.d.ts` | entry |
| `src/kit-worker-facade.ts` | http-guard |
| `src/kit-worker-response.ts` | http-guard |
| `src/leaderboards/` | profiles |
| `src/leaf-critical-css.ts` | content |
| `src/log-budget.ts` | observability |
| `src/mcp/` | content |
| `src/media-type.ts` | http-guard |
| `src/member-erasure.ts` | profiles |
| `src/member-reads.ts` | profiles |
| `src/members-directory.server.ts` | profiles |
| `src/not-found-suggestions.ts` | content |
| `src/oauth-code-state-length.ts` | auth |
| `src/oauth-journeys.ts` | auth |
| `src/pinned-assets.ts` | content |
| `src/privacy-content.ts` | content |
| `src/privacy-edge-cache.ts` | http-guard |
| `src/privacy-edge-entrypoint.ts` | entry |
| `src/privacy-edge-request.ts` | http-guard |
| `src/privacy-edge-router.ts` | entry |
| `src/privacy.ts` | content |
| `src/probes/` | observability |
| `src/profiles/` | profiles |
| `src/public-asset-paths.json` | content |
| `src/public-assets.ts` | content |
| `src/public-data/` | content |
| `src/qa.ts` | auth |
| `src/recovery-outcome.ts` | entry |
| `src/release-tag.ts` | observability |
| `src/request-log.ts` | observability |
| `src/return-journey.ts` | auth |
| `src/roles.ts` | auth |
| `src/route-ownership.ts` | entry |
| `src/faq-content.ts` | content |
| `src/faq-last-reviewed.ts` | content |
| `src/rules-content.ts` | content |
| `src/rules-last-updated.ts` | content |
| `src/same-origin.ts` | http-guard |
| `src/security-txt.ts` | content |
| `src/seo.ts` | content |
| `src/seo-json-ld.ts` | content |
| `src/seo-slots.ts` | content |
| `src/seo-responses.ts` | entry |
| `src/session-cookie.ts` | auth |
| `src/session-revocation.ts` | auth |
| `src/session-role-refresh.ts` | auth |
| `src/sessions.ts` | auth |
| `src/site-page.ts` | entry |
| `src/static-public.ts` | entry |
| `src/status-worker/` | observability |
| `src/steam/` | auth |
| `src/throttle.ts` | http-guard |
| `src/timezone-planner-edge.ts` | content |
| `src/timezone-planner-entrypoint.ts` | content |
| `src/timezone-planner.ts` | content |
| `src/up-body.ts` | observability |
| `src/up-config.ts` | observability |
| `src/up-database.ts` | observability |
| `src/up-migrations.ts` | observability |
| `src/up-queue.ts` | observability |
| `src/up-response.ts` | observability |
| `src/up-revision.ts` | observability |
| `src/up-timeout.ts` | observability |
| `src/up.ts` | observability |
| `src/version.ts` | observability |
| `src/webmcp-pilot.ts` | http-guard |
| `src/worker.ts` | entry |
| `src/write-recovery.tsx` | auth |
<!-- module-map:end -->

### Static file misses

Both public fallbacks check the inventory generated by `node ci/build-public-assets.mjs`.
Run it after adding, removing or renaming public files. The web build checks this list
and generates a separate inventory from Kit's output for both Worker entries.
For GET and HEAD, a known alias such as `/_app//version.json` now reaches ASSETS
and redirects with 307 to the canonical file instead of returning 404.
A missing alias such as `/_app//immutable/old.js` returns 404 without a lookup.
