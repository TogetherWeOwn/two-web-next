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
import { readContextSession as readSession } from "./session-hono";
import type { Env } from "./env";
import { operatorImageHosts } from "./config-warn";
import { internalErrorHandler, registerErrorHandlers } from "./errors";
import { registerEventRoutes } from "./events/routes";
import { callbackNoReferrer, leafInlineStyleCsp, robotsTag, SECURITY_HEADERS } from "./headers";
import { registerJoinRoutes } from "./join/route";
import { registerAiFriendlyRoutes } from "./ai-friendly/routes";
import { registerSeoLeaves } from "./seo-leaves";
import { registerStaticLeaves } from "./static-leaves";
import { profilesApp } from "./profiles/routes";
import { registerMcpRoutes } from "./mcp/hono-route";
import { registerPublicApiRoutes } from "./public-data/routes";
import { buildSecurityTxt } from "./security-txt";
import { readinessResponse } from "./up-response";
import { deployVersionResponse } from "./version";
import { discordSyncResponse, KIT_DISCORD_SYNC_ROUTE } from "./leaderboards/discord-sync";
import { requestLog } from "./request-log";
import { sameOrigin } from "./same-origin";
import { trustHosts } from "./trust-hosts";
import { authStatusScript } from "./auth-status";
import { expiredWriteBanner } from "./write-recovery";
import { freezeBanner } from "./freeze-banner";
import { withStreamedBody } from "./html-stream";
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

registerAuthRoutes(app, authHooks);

export { FALLBACK_INVITE, inviteDestination } from "./invite";

export { FRESH_LOGIN_LOCK_WAIT_MS, withFreshLoginUserLock } from "./http/session";
export { storeForEnv } from "./http/session";

registerStaticLeaves(app);

registerSeoLeaves(app);
registerJoinRoutes(app, { storeFor, issueSession });

registerAiFriendlyRoutes(app);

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

registerPublicApiRoutes(app);

registerMcpRoutes(app);

registerAlertProbe(app);
registerStagingVoiceMove(app);

export default app;
