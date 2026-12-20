import { catalogNamespace, catalogNotFound } from "./games/routes";
import { captureRefusal, captureResponse } from "./render-clock";
import { Hono } from "hono";
import { every } from "hono/combine";
import { secureHeaders } from "hono/secure-headers";
import { adminApp } from "./admin/routes";
import { registerAuthRoutes } from "./auth/routes";
import { authHooks, issueSession, storeFor } from "./auth/session-hooks";
import { registerAgentEventsRoute } from "./agent-events/hono-route";
import { registerAlertProbe } from "./alert-probe";
import { readCounts } from "./counts";
import { isDatabaseUnavailable } from "./db/errors";
import { readContextSession as readSession } from "./session-hono";
import type { Env, Session } from "./env";
import { operatorImageHosts } from "./config-warn";
import { Join, Home, type Notice } from "./pages";
import { internalErrorHandler, registerErrorHandlers } from "./errors";
import { registerEventRoutes } from "./events/routes";
import { registerHotzoneRoutes } from "./hotzones/routes";
import { discordEventsSource } from "./events/discord-transients";
import { dbFor } from "./admin/db";
import { cachedFeatured, cachedHomeUpcoming } from "./home-cache";
import { callbackNoReferrer, leafInlineStyleCsp, robotsTag, SECURITY_HEADERS } from "./headers";
import { registerJoinRoutes } from "./join/route";
import { registerAiFriendlyRoutes } from "./ai-friendly/routes";
import { registerSeoLeaves } from "./seo-leaves";
import { registerStaticLeaves } from "./static-leaves";
import { safeNext } from "./join/service";
import { profilesApp } from "./profiles/routes";
import { registerMcpRoutes } from "./mcp/hono-route";
import { registerPublicApiRoutes } from "./public-data/routes";
import { takeJoinResult } from "./return-journey";
import { buildSecurityTxt } from "./security-txt";
import { readinessResponse } from "./up-response";
import { deployVersionResponse } from "./version";
import { discordSyncResponse, KIT_DISCORD_SYNC_ROUTE } from "./leaderboards/discord-sync";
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

const staticSecurityHeaders = secureHeaders({
  // Edge-owned (TOG-8729): emitting HSTS from the app would pin local dev
  // machines to HTTPS, so the Hono default is explicitly off.
  strictTransportSecurity: false,
  // ZAP 90004; credentialless, not require-corp: cross-origin embeds are credential-free.
  crossOriginEmbedderPolicy: "credentialless",
  contentSecurityPolicy: {
    defaultSrc: ["'self'"],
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
    frameSrc: [
      (c) =>
        c.req.path === "/join" && ["GET", "HEAD"].includes(c.req.method)
          ? "https://discord.com/widget"
          : "'none'",
    ],
    styleSrc: ["'self'"],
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
    } catch (err) {
      c.res = await internalErrorHandler(err, c);
    }
    callbackNoReferrer(c);
  }),
);

app.use(
  "*",
  every(trustHosts(), async (c, next) =>
    catalogNamespace(new URL(c.req.url).pathname) ? catalogNotFound(c.req.raw) : next(),
  ),
);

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

registerAuthRoutes(app, authHooks);

export { FALLBACK_INVITE, inviteDestination } from "./invite";

export { FRESH_LOGIN_LOCK_WAIT_MS, withFreshLoginUserLock } from "./http/session";
export { storeForEnv } from "./http/session";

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
  const sessionPromise: Promise<{ session: Session | null; unavailable: boolean }> = readSession(
    c,
  ).then(
    (session) => ({ session, unavailable: false }),
    (err) => {
      if (err instanceof Error && err.name !== "Error" && !isDatabaseUnavailable(err)) throw err;
      // Driver messages can contain DSNs or session identifiers; only a fixed diagnostic is safe.
      console.warn("Home session unavailable; serving as guest.", {
        exception: "SessionReadFailure",
      });
      return { session: null as Session | null, unavailable: true };
    },
  );
  const countsPromise = readCounts(c.env);
  const flashedPromise = takeJoinResult(c);
  const homeUpcomingPromise = cachedHomeUpcoming(
    c.env,
    () => dbFor(c),
    () => discordEventsSource(c.env),
    new Date(),
    c.get("requestId"),
  );
  const featuredPromise = cachedFeatured(c.env, () => dbFor(c), new Date(), c.get("requestId"));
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

registerStaticLeaves(app);

registerSeoLeaves(app);

registerAiFriendlyRoutes(app);

registerJoinRoutes(
  app,
  { storeFor, issueSession },
  {
    joinPage: async (c, props) => {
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
  },
);

app.get("/.well-known/security.txt", (c) => {
  c.header("content-type", "text/plain; charset=utf-8");
  c.header("cache-control", "public, max-age=3600");
  return c.body(buildSecurityTxt(c.env.APP_URL));
});
registerAgentEventsRoute(app);

app.get("/up", (c) => readinessResponse(c.env, (work) => c.executionCtx.waitUntil(work)));
app.get("/version", (c) => deployVersionResponse(c.env.CF_VERSION_METADATA));
app.get(KIT_DISCORD_SYNC_ROUTE.path, (c) => discordSyncResponse(c.env));

registerErrorHandlers(app);

app.route("/admin", adminApp());

app.route("/", profilesApp());

registerEventRoutes(
  app,
  async (c) => readSession(c),
  async (c) => readSession(c, false),
);

registerHotzoneRoutes(app);

registerPublicApiRoutes(app);

registerMcpRoutes(app);

registerAlertProbe(app);
registerStagingVoiceMove(app);

export default app;
