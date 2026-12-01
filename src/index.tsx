import { catalogNamespace, catalogNotFound } from "./games/routes";
import { captureRefusal, captureResponse } from "./render-clock";
import { Hono } from "hono";
import { every } from "hono/combine";
import { secureHeaders } from "hono/secure-headers";
import { adminApp } from "./admin/routes";
import { registerAuthRoutes } from "./auth/routes";
import { authHooks, issueSession, storeFor } from "./auth/session-hooks";
import { registerAgentEventsRoute } from "./agent-events/route";
import { registerAlertProbe } from "./alert-probe";
import { readCounts } from "./counts";
import { isDatabaseUnavailable } from "./db/errors";
import { readContextSession as readSession } from "./session-hono";
import type { Env, Session } from "./env";
import { operatorImageHosts } from "./config-warn";
import { Join, Home, type Notice } from "./pages";
import { renderJoinRecovery } from "./recovery-hono";
import { internalErrorHandler, registerErrorHandlers } from "./errors";
import { registerEventRoutes } from "./events/routes";
import { registerHotzoneRoutes } from "./hotzones/routes";
import { discordEventsSource } from "./events/discord-transients";
import { dbFor } from "./admin/db";
import { cachedFeatured, cachedHomeUpcoming } from "./home-cache";
import { leafInlineStyleCsp, robotsTag, SECURITY_HEADERS } from "./headers";
import { withRumBeaconScriptSrc } from "./http/secure-headers";
import { registerJoinRoutes } from "./join/route";
import { registerAiFriendlyRoutes } from "./ai-friendly/routes";
import { registerSeoLeaves } from "./seo-leaves";
import { registerStaticLeaves } from "./static-leaves";
import { safeNext } from "./join/service";
import { profilesApp } from "./profiles/routes";
import { registerMcpRoutes } from "./mcp/routes";
import { registerPublicApiRoutes } from "./public-data/routes";
import { takeJoinResult } from "./return-journey";
import { buildSecurityTxt } from "./security-txt";
import { readinessResponse } from "./up-response";
import { deployVersionResponse } from "./version";
import { requestLog, safeRequestId } from "./request-log";
import { sameOrigin } from "./same-origin";
import { trustHosts } from "./trust-hosts";
import { authStatusScript } from "./auth-status";
import { expiredWriteBanner } from "./write-recovery";
import { freezeBanner } from "./freeze-banner";
import { withStreamedBody } from "./html-stream";
import { webmcpPilot } from "./webmcp-pilot";
import { registerStagingVoiceMove } from "./probes/staging-voice-move";

export { faqLastReviewed } from "./faq-last-reviewed";
export { rulesLastUpdated } from "./rules-last-updated";

const app = new Hono<{ Bindings: Env }>();

// Wire encoding, outermost (TWO-7591): staged edge probes showed every HTML
// response leaving with a fixed Content-Length plus `cache-control:
// no-transform`, the platform's untransformable-body marker, so Lighthouse
// saw raw HTML while CSS/JSON compressed. Streaming the final response body
// drops the declared length so the edge applies its own br/gzip negotiation.
// Registered before requestLog so its post-next wrap sees the fully settled
// response; Hono's header-merge copy preserves the streamed body and the
// automatic encodeBody default. Same seam serves the Kit worker's Hono
// fallback via honoFetch; Kit-resolved pages stream in route-ownership's
// decorateKitResponse so hooks.server.ts stays a pure env binding.
app.use("*", async (c, next) => {
  await next();
  c.res = withStreamedBody(c.res);
});

// The violation sink (TOG-10107): the CSP report-to directive selects the
// Reporting-Endpoints group. No report-uri: it is deprecated (ZAP 10055
// notices flag it) and report-to is Baseline in current browsers.
// Omit the deprecated Report-To header: unlike Reporting-Endpoints, it
// requires absolute HTTPS URLs, not this same-origin relative destination.
const CSP_REPORT_ENDPOINT = "/csp-reports";

// The four static headers (fonts byte-identical to SECURITY_HEADERS in
// src/headers.ts — the tested copy; the parity test pins both sides so drift
// fails the build). X-Frame-Options is DENY: nothing frames this site
// (TOG-5469). Registered globally, not on a route group: the DB-free funnel
// leaves and the mounted admin/profile sub-apps inherit it from the outer
// dispatch. The CSP shape + report sink belong to the CSP-report slice
// (TOG-10107) and are configured above; the staging X-Robots-Tag lives in
// the robotsTag middleware below. Strict-Transport-Security is explicitly
// disabled here (strictTransportSecurity: false below): the edge owns it
// (TOG-8729) — Hono defaults it on, and emitting it from the app would pin
// local dev machines to HTTPS. The absence is pinned in test/seo-headers.
// One security-header wrapper (the exposure inventory in
// test/member-exposure.test.ts pins middleware multiplicity): secureHeaders
// plus the staging X-Robots-Tag plus the content-leaf inline-style hash.
// Mounted sub-apps inherit all three from this outer dispatch, including
// refusals from the same-origin guard.
const staticSecurityHeaders = secureHeaders({
  // Edge-owned (TOG-8729): emitting HSTS from the app would pin local dev
  // machines to HTTPS, so the Hono default is explicitly off.
  strictTransportSecurity: false,
  // ZAP 90004; credentialless, not require-corp: cross-origin embeds are credential-free.
  crossOriginEmbedderPolicy: "credentialless",
  contentSecurityPolicy: {
    defaultSrc: ["'self'"],
    // Restored legacy directives (W16b TOG-11942): object-src 'none' (no
    // <object>/<embed> anywhere in src/), base-uri 'self', connect-src
    // 'self' (island fetch targets are same-origin paths). The remaining
    // legacy delta — upgrade-insecure-requests — is left out: every source
    // list is 'self' or an explicit https:// host, so an http: subresource is
    // blocked rather than upgraded, and HTTPS itself is edge-owned (TOG-8729).
    baseUri: ["'self'"],
    connectSrc: ["'self'"],
    objectSrc: ["'none'"],
    imgSrc: [
      "'self'",
      (c) =>
        operatorImageHosts((c.env as Env).FEATURED_IMAGE_HOSTS)
          .map((host) => `https://${host}`)
          .join(" "),
    ],
    // Only join reads embed the widget; other routes cannot frame anything.
    frameSrc: [
      (c) =>
        c.req.path === "/join" && ["GET", "HEAD"].includes(c.req.method)
          ? "https://discord.com/widget"
          : "'none'",
    ],
    // The static policy stays 'self'-only on every route. Inline styles on /
    // and content leaves are allowlisted per-route by leafInlineStyleCsp
    // below; other routes keep the self-only style policy.
    styleSrc: ["'self'"],
    // Public pages also allow the Cloudflare Web Analytics beacon paths:
    // withRumBeaconScriptSrc in the wrapper below, the twin of securityHeadersFor.
    scriptSrc: ["'self'"],
    fontSrc: ["'self'"],
    frameAncestors: ["'none'"],
    formAction: ["'self'"],
    reportTo: "csp-endpoint",
  },
  xContentTypeOptions: SECURITY_HEADERS["X-Content-Type-Options"],
  referrerPolicy: SECURITY_HEADERS["Referrer-Policy"],
  xFrameOptions: SECURITY_HEADERS["X-Frame-Options"],
  permissionsPolicy: {
    camera: [],
    microphone: [],
    geolocation: [],
  },
  reportingEndpoints: [{ name: "csp-endpoint", url: CSP_REPORT_ENDPOINT }],
});

app.use("*", (c, next) =>
  requestLog(c, async () => {
    try {
      await staticSecurityHeaders(c, next);
      await robotsTag(c, async () => {});
      leafInlineStyleCsp(c);
      const csp = c.res.headers.get("Content-Security-Policy") ?? "";
      // The raw pathname, not Hono's decoded path, so malformed encoding fails closed.
      const widened = withRumBeaconScriptSrc(csp, {
        path: new URL(c.req.url).pathname,
        cookie: c.req.header("cookie"),
        referer: c.req.header("referer"),
      });
      if (widened !== csp) c.res.headers.set("Content-Security-Policy", widened);
    } catch (err) {
      // Handler errors already became responses; one thrown by this
      // post-processing would skip requestLog, so settle the final 500 here.
      c.res = await internalErrorHandler(err, c);
    }
  }),
);

// TrustHosts re-expression (W16: TOG-10110): refuse foreign Host values
// before routing. Mounted after secureHeaders (refusals leave hardened) and
// before every route; absolute URLs never derive from Host (all from APP_URL).
app.use(
  "*",
  every(trustHosts(), async (c, next) =>
    catalogNamespace(new URL(c.req.url).pathname) ? catalogNotFound(c.req.raw) : next(),
  ),
);

// Before throttles, session rotation, body parsing, or any mounted handler.
app.use("*", sameOrigin);
if (typeof __TWO_LOCAL_CAPTURE__ !== "undefined" && __TWO_LOCAL_CAPTURE__ === true) {
  app.use("*", async (c, next) => {
    const refusal = captureRefusal(c.req.raw, c.env);
    if (refusal) return refusal;
    await next();
    c.res = captureResponse(c.req.raw, c.env, c.res);
  });
}
app.use("*", authStatusScript);
app.use("*", expiredWriteBanner);
app.use("*", freezeBanner);
app.use("*", webmcpPilot);

// Both auth entry points use the same store and session issuer.
registerAuthRoutes(app, authHooks);

// The Discord invite floor lives in ./invite so the join journey's recovery
// page can share it (same file the /discord redirect uses).
export { FALLBACK_INVITE, inviteDestination } from "./invite";

export { FRESH_LOGIN_LOCK_WAIT_MS, withFreshLoginUserLock } from "./http/session";
export { storeForEnv } from "./http/session";

// One banner sentence per ordinary-login failure meaning (TOG-10355): denied
// (they cancelled) is distinct from unavailable (Discord did not answer) and
// from the generic/expired "didn't complete". Discord's error_description is
// never echoed anywhere — the banner is our copy.
const NOTICES = new Set([
  "joined",
  "already_member",
  "join_failed",
  "signin_failed",
  "signin_denied",
  "signin_unavailable",
]);

app.get("/", async (c) => {
  const n = c.req.query("n");
  const notice = (n && NOTICES.has(n) ? n : null) as Notice;
  // Each homepage read opens its own web-DB client: the two transactions run
  // on parallel max:1 connections like pre-#856, never serialized behind one
  // shared client.
  // Independent reads start together: the session (web DB), the counts (bot
  // DB), the one-shot flash (signed cookie only) and the guest-invariant
  // homepage data (shared short-TTL cache, never per-session). Sequential
  // awaits summed every round trip into the server time here.
  // A DB outage must not break the funnel, including session setup. Fail closed to guest.
  const sessionPromise: Promise<{ session: Session | null; unavailable: boolean }> = readSession(
    c,
  ).then(
    (session) => ({ session, unavailable: false }),
    (err) => {
      // Keep the opaque session-failure fallback, not named non-outage exceptions.
      // Rotation errors arrive already normalized (classified outage or plain
      // Error), so they render sessionUnavailable here; a revoked/expired row
      // already returned null above (guest) without reaching rotation.
      if (err instanceof Error && err.name !== "Error" && !isDatabaseUnavailable(err)) throw err;
      // Driver messages can contain DSNs or session identifiers; only a fixed diagnostic is safe.
      console.warn("Home session unavailable; serving as guest.", {
        exception: "SessionReadFailure",
      });
      return { session: null as Session | null, unavailable: true };
    },
  );
  // The counts read degrades to the empty state when the bot DB is down — never a 500 on the
  // funnel top (ports two-web CountsReader::remember's never-throw contract).
  const countsPromise = readCounts(c.env);
  // One-shot join confirmation (legacy join_result flash): first render consumes it.
  // A failure landing drops a stale success flash instead — the current failure
  // explanation wins over an older journey's success (TOG-10356 review).
  const flashedPromise = takeJoinResult(c);
  // ExecutionContext is absent outside the Worker (tests, some adapters):
  // the guest cache is isolate-local memory only, so it needs no background
  // scheduling; the context is passed through for signature compatibility.
  let executionCtx: ExecutionContext | undefined;
  try {
    executionCtx = c.executionCtx as unknown as ExecutionContext;
  } catch {
    executionCtx = undefined;
  }
  const homeUpcomingPromise = cachedHomeUpcoming(
    c.env,
    () => dbFor(c),
    () => discordEventsSource(c.env),
    new Date(),
    executionCtx,
    c.get("requestId"),
  );
  const featuredPromise = cachedFeatured(
    c.env,
    () => dbFor(c),
    new Date(),
    executionCtx,
    c.get("requestId"),
  );
  const [{ session, unavailable: sessionUnavailable }, counts, flashed, homeUpcoming, featured] =
    await Promise.all([
      sessionPromise,
      countsPromise,
      flashedPromise,
      homeUpcomingPromise,
      featuredPromise,
    ]);
  const joinResult = [
    "join_failed",
    "signin_failed",
    "signin_denied",
    "signin_unavailable",
  ].includes(notice ?? "")
    ? null
    : flashed;
  c.header("cache-control", "private, no-store");
  return c.html(
    <Home
      session={session}
      sessionUnavailable={sessionUnavailable}
      notice={notice}
      joinResult={joinResult}
      inviteUrl={c.env.DISCORD_INVITE_URL}
      appUrl={c.env.APP_URL}
      counts={counts}
      upcomingEvents={homeUpcoming.items}
      eventsUnavailable={homeUpcoming.unavailable}
      featured={featured}
      imageHosts={c.env.FEATURED_IMAGE_HOSTS}
    />,
  );
});

// Database-free static leaves (`/discord`, `/login`, `/community`, `/about`,
// `/faq`, `/rules`): registered in ./static-leaves so the Worker entry stays
// under the M3 file-size gate. Paths, status codes, cache headers and the
// `safeNext` policy live there verbatim.
registerStaticLeaves(app);

// Policy/SEO leaves (`/privacy`, `/sitemap_index.xml`, `/robots.txt`,
// `POST /csp-reports`): registered in ./seo-leaves so the Worker entry stays
// under the M3 file-size gate. Paths, status codes, cache headers and the
// DB-degrades-to-static sitemap policy live there verbatim. Registered before
// the join journey so the CSP sink keeps its pre-session placement.
registerSeoLeaves(app);

// AI-friendly machine formats: `/llms.txt` + curated `.md`
// alternates. New routes, not Accept negotiation — one media type per route.
// Viewer-independent by construction (no session read), so the HTML pages
// above link out with `rel=alternate` and staging noindexes the .md surface.
registerAiFriendlyRoutes(app);

// The one-click join journey (W6: TOG-9685). /join is the database-free page;
// /join/discord + /join/callback run the throttled OAuth round trip with the
// synchronous bot add. JoinAttempt rows land in Postgres when DATABASE_URL is
// set; without it the journey degrades to no persistence (never a 500).
registerJoinRoutes(
  app,
  { storeFor, issueSession },
  {
    joinPage: async (c, props) => {
      // Carrying the join-result flash makes the response viewer-specific:
      // the static page keeps its shared-cache TTL only when there is nothing
      // to consume (otherwise a guest could read another member's banner).
      // Vary stays on every variant: the representation depends on the flash
      // cookie even when this view has nothing to consume. A presence snapshot
      // can already be old at render time, so never cache the response; the
      // static page without presence keeps its 3600 s TTL.
      const joinResult = await takeJoinResult(c);
      c.header(
        "cache-control",
        joinResult
          ? "private, no-store"
          : props.widgetSnapshot
            ? "no-store"
            : "public, max-age=3600",
      );
      c.header("vary", "Cookie");
      return c.html(
        <Join
          inviteUrl={props.inviteUrl}
          widgetUrl={props.widgetUrl}
          widgetSnapshot={props.widgetSnapshot}
          next={props.next}
          source={props.source}
          appUrl={c.env.APP_URL}
          joinResult={joinResult}
          notice={props.notice}
        />,
      );
    },
    recovery: renderJoinRecovery,
  },
);

// RFC 9116 disclosure file. Database-free like robots.txt: no session, cookie or DB read.
// Stays in the Worker entry: it arrived after the SEO/CSP extraction slice
// (its own module owns the body builder) and is not part of `registerSeoLeaves`.
app.get("/.well-known/security.txt", (c) => {
  c.header("content-type", "text/plain; charset=utf-8");
  c.header("cache-control", "public, max-age=3600");
  return c.body(buildSecurityTxt(c.env.APP_URL));
});
registerAgentEventsRoute(app);

app.get("/up", (c) => readinessResponse(c.env, (work) => c.executionCtx.waitUntil(work)));
app.get("/version", (c) => deployVersionResponse(c.env.CF_VERSION_METADATA));

// Branded error pages (N2: TOG-9906) — DB-free, never echo internals.
registerErrorHandlers(app);

// Admin panel (W11 pt1): moderator-only HTML tables + forms. The guard
// redirects guests to Discord OAuth and 403s signed-in non-moderators.
app.route("/admin", adminApp());

// Member journeys (W7): /profile, /members/:user. Gate + member-access-log are
// scoped to those paths inside profilesApp; see src/profiles/routes.tsx.
app.route("/", profilesApp());

// W8: public events pages, /events.json and moderator event writes.
registerEventRoutes(
  app,
  async (c) => readSession(c),
  async (c) => readSession(c, false),
);

// Hot zones: public aggregate heatmaps.
registerHotzoneRoutes(app);

// A3: bounded session-free public read API + OpenAPI spec. No session
// readers: every representation is published-only and identical for all
// viewers, so the shared isolate-local cache needs no cookie partitioning.
registerPublicApiRoutes(app);

// B2: stateless public read-only MCP at POST /mcp. Same posture as A3 — no
// session readers, published-only tools, shared rate budget — behind the
// exact-path transport guard in ./mcp/routes (the global same-origin rule
// keeps one exact-path exemption for POST /mcp and is otherwise untouched).
registerMcpRoutes(app);

registerAlertProbe(app);
registerStagingVoiceMove(app);

export default app;
