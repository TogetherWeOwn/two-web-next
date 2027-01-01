import {
  catalogNamespace,
  catalogNotFound,
  DEALS_MARKDOWN_PATH,
  gameDetailOrShareSlugFromPath,
  gameMarkdownSlugFromPath,
} from "./games/routes";

import { clearedCookieHeader } from "./http/signed-cookie";
import {
  EVENT_MARKDOWN_ENDPOINT_ID,
  EVENT_MARKDOWN_PATH,
} from "./ai-friendly/kit-event-markdown-routes";
import type { AccessSink } from "./access-log";
import { KIT_ALERT_PROBE_ROUTE } from "./alert-probe";
import { CROSSPLAY_PATH } from "./crossplay";
import { isLiveRefresh } from "./discord-live/page";
import { liveViewer } from "./discord-live/reader";
import { fetchKitEventWrite, matchEventWrite } from "./events/kit-event-write-fetch";
import {
  isKitFallbackDocument,
  robotsTagFor,
  securityHeadersFor,
  withKitFallbackStyleCsp,
} from "./headers";
import { KIT_STAGING_VOICE_ROUTES } from "./probes/staging-voice-move";
import { requestReference, setObservedRoute, writeHttpRequestLog } from "./request-log";
import { setReleaseMetadata } from "./release-tag";
import { withStreamedBody } from "./html-stream";
import { applySingleValidator } from "./http/conditional";
import { withErrorReference } from "./http/error-reference";
import { brandedNotFoundFallback } from "./http/not-found";
import { decodeRoutePath, decodeSinglePath } from "./http/path";
import { endpointFailure, negotiatedPageRefusal, opsCrossOriginResponse } from "./error-responses";
import { KIT_HOTZONE_SIGNAL_ROUTE } from "./hotzones/kit-signal-route";
import { refuseHotzone } from "./hotzones/refusal";
import { parseSeasonParam } from "./hotzones/season";
import { isPublicAssetPath } from "./public-assets";
import { KIT_CSP_REPORTS_ROUTE } from "./kit-csp-reports-fetch";
import type { KitHomePanels } from "./kit-home-panels";
import type { KitLocals } from "./kit-session";
import type { RecoveryRender } from "./recovery-outcome";
import { isKitNoticeDocument, readKitRestoredWrite } from "./kit-restored-write";
import { EXPIRED_WRITE_COOKIE } from "./write-recovery";
import { type MemberRead, memberReadResponse } from "./member-reads";
import { JOIN_RESULT_COOKIE } from "./return-journey";
import { SAME_ORIGIN_EXEMPTIONS, UNSAFE_METHODS } from "./http/same-origin";
import { isTrustedHost, isTrustedRequest } from "./http/trust-hosts";
import {
  ADMIN_EVENT_CANCEL_FORM_PATH,
  ADMIN_EVENT_DUPLICATE_FORM_PATH,
  ADMIN_EVENT_PUBLISH_FORM_PATH,
  adminFormPath,
  admitsKitAdmin,
  isKitAdminRsvpForm,
  kitAdminAdmission,
  KIT_ADMIN_OPS_ROUTES,
  KIT_QUEUE_PREVIEW_ID,
  KIT_QUEUE_PREVIEW_ROUTE,
  kitFeaturedAction,
  privateAdminResponse,
  usesKitDefaultAction,
} from "./admin/kit-serving";
import { fetchKitEventForm } from "./admin/event-form";
import { fetchKitFeaturedAction } from "./admin/featured-actions";
import { KIT_AFFILIATE_PROGRAM_ROUTES } from "./admin/kit-affiliate-programs";
import { KIT_GAME_REVIEW_ADMIN_ROUTES as REVIEWS } from "./admin/kit-game-reviews";
import { KIT_ADMIN_FEATURED_LEGACY_ROUTES } from "./admin/kit-featured-legacy-routes";
import type { Env } from "./env";
import { fetchPublicFallback, type ProtectedPageBoundary } from "./kit-public-fallback";
import { PLANNER_PATH } from "./timezone-planner";
import { KIT_UP_ROUTE } from "./up-response";
import { KIT_VERSION_ROUTE } from "./version";
import { KIT_DISCORD_SYNC_ROUTE } from "./leaderboards/discord-sync";

export type RouteOwner = "kit" | "unmatched";

export type RouteReads = "public" | MemberRead;

export interface OwnedRoute {
  method: string;
  path: string;
  enabled: boolean;
  reads?: RouteReads;
}

export interface RouteDecision {
  method: string;
  path: string;
}

const ADMIN_EVENT_CREATE_REDIRECT = "/admin/events/create";
const ADMIN_EVENT_EDIT_REDIRECT = "/admin/events/:key/edit";
const ADMIN_EVENT_EDIT_REDIRECT_ID = "/admin/events/[key]/edit";

export const ROUTE_MANIFEST: OwnedRoute[] = [
  {
    method: "GET",
    path: "/",
    enabled: true,
    reads: { resource: "member", action: "list", route: "home" },
  },
  { method: "GET", path: "/events/past", enabled: true, reads: "public" },
  { method: "GET", path: "/events", enabled: true, reads: "public" },
  { method: "GET", path: "/about", enabled: true, reads: "public" },
  { method: "GET", path: "/privacy", enabled: true, reads: "public" },
  { method: "GET", path: "/rules", enabled: true, reads: "public" },
  { method: "GET", path: "/terms", enabled: true, reads: "public" },
  { method: "GET", path: "/faq", enabled: true, reads: "public" },
  { method: "GET", path: "/join", enabled: true, reads: "public" },
  {
    method: "GET",
    path: "/admin",
    enabled: true,
    reads: { resource: "dashboard", action: "view", route: "admin.dashboard" },
  },
  {
    method: "GET",
    path: "/admin/featured",
    enabled: true,
    reads: { resource: "featured_contents", action: "list", route: "admin.featured.index" },
  },
  {
    method: "GET",
    path: "/admin/featured/new",
    enabled: true,
    reads: { resource: "featured_contents", action: "view", route: "admin.featured.create" },
  },
  {
    method: "GET",
    path: "/admin/featured/:id",
    enabled: true,
    reads: { resource: "featured_contents", action: "view", route: "admin.featured.edit" },
  },
  {
    method: "GET",
    path: "/admin/activity-log",
    enabled: true,
    reads: { resource: "activity_log", action: "list", route: "admin.activity-log.index" },
  },
  {
    method: "GET",
    path: "/admin/events",
    enabled: true,
    reads: { resource: "events", action: "list", route: "admin.events.index" },
  },
  {
    method: "GET",
    path: "/admin/events/new",
    enabled: true,
    reads: { resource: "events", action: "view", route: "admin.events.create" },
  },
  {
    method: "GET",
    path: "/admin/events/create",
    enabled: true,
    reads: { resource: "events", action: "view", route: "admin.events.legacy-create" },
  },
  {
    method: "GET",
    path: "/admin/events/:key",
    enabled: true,
    reads: { resource: "events", action: "view", route: "admin.events.edit" },
  },
  {
    method: "GET",
    path: "/admin/events/:key/edit",
    enabled: true,
    reads: { resource: "events", action: "view", route: "admin.events.legacy-edit" },
  },
  {
    method: "GET",
    path: "/admin/join-attempts",
    enabled: true,
    reads: { resource: "join_attempts", action: "list", route: "admin.join-attempts.index" },
  },
  {
    method: "GET",
    path: "/admin/join-attempts/:id",
    enabled: true,
    reads: { resource: "join_attempts", action: "view", route: "admin.join-attempts.show" },
  },
  { method: "GET", path: "/auth/recover", enabled: true, reads: "public" },
  {
    method: "GET",
    path: "/profile",
    enabled: true,
    reads: { resource: "profile", action: "view", route: "profile" },
  },
  {
    method: "GET",
    path: "/members",
    enabled: true,
    reads: { resource: "member-directory", action: "list", route: "members.directory" },
  },
  {
    method: "GET",
    path: "/members/:user",
    enabled: true,
    reads: { resource: "profile", action: "view", route: "profiles.show" },
  },
  { method: "GET", path: "/hotzones", enabled: true, reads: "public" },
  { method: "GET", path: "/hotzones/joins", enabled: true, reads: "public" },
  { method: "GET", path: "/hotzones/voice", enabled: true, reads: "public" },
  { method: "GET", path: "/hotzones/games", enabled: true, reads: "public" },
  KIT_HOTZONE_SIGNAL_ROUTE,
  {
    method: "GET",
    path: "/leaderboards/members",
    enabled: true,
    reads: { resource: "leaderboard", action: "list", route: "leaderboards.members" },
  },
  {
    method: "GET",
    path: "/e/:key",
    enabled: true,
    reads: { resource: "member", action: "list", route: "events.page" },
  },
];

const ATTENDANCE_FIXTURE_PATH = "/admin/attendance";

/** Unreleased moderator pages that only a loopback test Worker may open. */
export function fixtureManifestFor(env: {
  APP_URL?: string;
  includeReconciliation?: boolean;
  includeAttendance?: boolean;
}): OwnedRoute[] | undefined {
  const wantReconciliation = env.includeReconciliation === true;
  const wantAttendance = env.includeAttendance === true;
  if (!wantReconciliation && !wantAttendance) return undefined;
  const app = URL.parse(env.APP_URL ?? "");
  // URL keeps the brackets on an IPv6 hostname ("[::1]").
  if (
    app?.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "::1", "[::1]"].includes(app.hostname)
  )
    return undefined;
  const routes = [...ROUTE_MANIFEST];
  if (wantReconciliation) {
    const detailPath = "/admin/reconciliation/:key";
    const reads = [
      ["/admin/reconciliation", "list", "admin.reconciliation.index"],
      [detailPath, "view", "admin.reconciliation.show"],
    ] as const;
    for (const [path, action, route] of reads) {
      routes.push({
        method: "GET",
        path,
        enabled: true,
        reads: { resource: "reconciliation", action, route },
      });
    }
    routes.push({
      method: "POST",
      path: detailPath,
      enabled: true,
      reads: { resource: "reconciliation", action: "view", route: "admin.reconciliation.show" },
    });
  }
  if (wantAttendance) {
    routes.push({
      method: "GET",
      path: ATTENDANCE_FIXTURE_PATH,
      enabled: true,
      reads: { resource: "event_attendance", action: "view", route: "admin.attendance.show" },
    });
  }
  return routes;
}

export const KIT_RENDERER_HEADER = "x-two-renderer";
export const KIT_RENDERER_VALUE = "kit";

const RESERVED_API_ROOT = "/api";
const RESERVED_EXACT = new Set(["/up", "/version", "/csp-reports"]);
// Keep adapter assets out of the route manifest. A request that reaches
// the hook must pass the host check before the ASSETS lookup.
const KIT_ASSET_ROOT = "/_app";

// Kit data requests carry the page path with this suffix; ownership follows
// the underlying page, with or without CSR.
const DATA_SUFFIX = "/__data.json";

function normalizePath(path: string, stripData = true): string | null {
  const withoutData =
    stripData && path.endsWith(DATA_SUFFIX) ? path.slice(0, -DATA_SUFFIX.length) : path;
  const decoded = decodeSinglePath(withoutData);
  if (decoded === null) return null;
  // An encoded data suffix (%5F is "_") decodes into the suffix; strip again
  // so /events/past/%5F%5Fdata.json follows its page like the literal form.
  const base =
    stripData && decoded.endsWith(DATA_SUFFIX) ? decoded.slice(0, -DATA_SUFFIX.length) : decoded;
  // Treat non-root trailing-slash variants as distinct paths.
  if (base.length > 1 && base.endsWith("/")) return null;
  return base || "/";
}

function isInNamespace(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

function isReservedPath(path: string): boolean {
  return RESERVED_EXACT.has(path) || isInNamespace(path, RESERVED_API_ROOT);
}

function matchPattern(pattern: string, path: string): boolean {
  const patternParts = pattern.split("/");
  const pathParts = path.split("/");
  if (patternParts.length !== pathParts.length) return false;
  return patternParts.every((part, i) => part.startsWith(":") || part === pathParts[i]);
}

function bestMatch(path: string, manifest: OwnedRoute[]): OwnedRoute | undefined {
  let best: OwnedRoute | undefined;
  let bestStatic = -1;
  for (const entry of manifest) {
    const pattern = entry.path;
    const exact = !pattern.includes(":");
    if (exact ? pattern !== path : !matchPattern(pattern, path)) continue;
    const statics = exact
      ? Number.MAX_SAFE_INTEGER
      : pattern.split("/").filter((p) => !p.startsWith(":")).length;
    if (statics > bestStatic) {
      best = entry;
      bestStatic = statics;
    }
  }
  return best;
}

function enabledRouteFor(
  decision: RouteDecision,
  manifest: OwnedRoute[],
  {
    stripData = true,
    reservedReleases,
  }: {
    stripData?: boolean;
    reservedReleases?: readonly RouteDecision[];
  } = {},
): OwnedRoute | undefined {
  // A malformed single signal still has a specific season/unknown-signal
  // refusal. Never let a decoding failure select a grid or a different page.
  const normalized =
    normalizePath(decision.path, stripData) ??
    (/^\/hotzones\/[^/]+$/.test(decision.path) ? decision.path : null);
  if (normalized === null || isInNamespace(normalized, KIT_ASSET_ROOT)) return undefined;
  const reserved = isReservedPath(normalized);
  const upper = decision.method.toUpperCase();
  const lookup = upper === "HEAD" ? "GET" : upper;
  if (
    reserved &&
    (decision.path !== normalized ||
      !reservedReleases?.some(
        (release) => release.method === lookup && release.path === normalized,
      ))
  ) {
    return undefined;
  }
  const candidates = manifest.filter((entry) => entry.method.toUpperCase() === lookup);
  const best = bestMatch(normalized, candidates);
  if (!best?.enabled) return undefined;
  if (reserved && (best.path !== normalized || best.path.includes(":"))) return undefined;
  return best;
}

export function resolveRouteOwner(
  decision: RouteDecision,
  manifest: OwnedRoute[] = ROUTE_MANIFEST,
  reservedReleases?: readonly RouteDecision[],
): RouteOwner {
  return enabledRouteFor(decision, manifest, { reservedReleases }) ? "kit" : "unmatched";
}

export function decideRoute(request: Request, manifest: OwnedRoute[] = ROUTE_MANIFEST, url?: URL) {
  // Kit has already stripped a literal data suffix from event.url. Do not
  // strip again: an encoded suffix is not a Kit data request.
  return enabledRouteFor(
    { method: request.method, path: (url ?? new URL(request.url)).pathname },
    manifest,
    { stripData: !url },
  );
}

export function decideOwner(request: Request, manifest: OwnedRoute[] = ROUTE_MANIFEST): RouteOwner {
  return decideRoute(request, manifest) ? "kit" : "unmatched";
}

function viewerOf(locals: unknown): string | null {
  const bridged = locals as Partial<KitLocals> | undefined;
  return bridged?.status === "authenticated" ? (bridged.session?.userId ?? null) : null;
}

function kitRequestId(locals: unknown): string | undefined {
  const id = (locals as { requestId?: unknown } | undefined)?.requestId;
  return typeof id === "string" ? id : undefined;
}

export interface HookEventLike {
  request: Request;
  url: URL;
  route: { id?: string | null } | null | undefined;
  locals?: unknown;
  isDataRequest?: boolean;
}

export interface KitResolveOptions {
  transformPageChunk?: (input: { html: string }) => string;
}

declare const __TWO_WEB_1033_COMPAT__: boolean;

export interface HookDispatchDeps {
  catalog?: { games?: string; deals?: string; index?: string };
  appUrl: string;
  admin?: { env: Env; completeForm: () => never };
  sessionSecret?: string;
  publicEnv?: Env;
  notFoundPage?: (path: string) => Promise<string>;
  featuredImageHosts?: string;
  resolveUnmatched?: (request: Request) => Promise<Response>;
  resolve: (event: HookEventLike, opts?: KitResolveOptions) => Promise<Response>;
  manifest?: OwnedRoute[];
  recoveryPage?: (request: Request, render: RecoveryRender, requestId: string) => Promise<Response>;
  fixtureAdminDashboard?: boolean;
  fixtureAdminAttendance?: boolean;
  sessionFor?: (event: HookEventLike) => Promise<KitLocals>;
  homePanelsFor?: (request: Request, viewer: Promise<string | null>) => Promise<KitHomePanels>;
  homeRenewalFor?: (event: HookEventLike) => Promise<string | null>;
  eventsRenewalFor?: (event: HookEventLike) => Promise<string[] | null>;
  authStatusCookieFor?: (
    event: HookEventLike,
    releasedAccountDocument?: boolean,
  ) => Promise<string | null>;
  eventDetailRotationFor?: (event: HookEventLike) => Promise<string | null>;
  adminRenewalFor?: (event: HookEventLike) => Promise<string | null>;
  accessSink?: () => Promise<AccessSink | null>;
  afterMemberRead?: (event: HookEventLike, response: Response) => Promise<void>;
  pastArchive?: (
    request: Request,
    render: () => Promise<Response>,
    requestId?: string,
  ) => Promise<Response>;
  eventsPage?: (
    request: Request,
    render: () => Promise<Response>,
    requestId?: string,
  ) => Promise<Response>;
  eventDetail?: (
    request: Request,
    render: () => Promise<Response>,
    requestId?: string,
  ) => Promise<Response>;
  hotzones?: (
    request: Request,
    render: () => Promise<Response>,
    requestId?: string,
  ) => Promise<Response>;
  apiFamilies?: readonly KitApiFamily[];
  versionMetadata?: { tag?: unknown };
}

function decorateKitResponse(
  response: Response,
  event: HookEventLike,
  appUrl: string,
  featuredImageHosts?: string,
): Response {
  response.headers.set(KIT_RENDERER_HEADER, KIT_RENDERER_VALUE);
  for (const [name, value] of securityHeadersFor(
    { path: event.url.pathname, method: event.request.method, search: event.url.search },
    featuredImageHosts,
  )) {
    response.headers.set(name, value);
  }
  const contentType = response.headers.get("content-type") ?? "";
  // Keep the explicit charset on HTML documents.
  if (contentType === "text/html") response.headers.set("Content-Type", "text/html; charset=UTF-8");
  if (contentType.includes("text/html")) {
    const tag = robotsTagFor(appUrl, event.url.hostname);
    if (tag) response.headers.set("X-Robots-Tag", tag);
  }
  return withStreamedBody(response);
}

async function allowlistKitFallbackStyle(response: Response): Promise<void> {
  if (response.status < 400) return;
  if (!(response.headers.get("content-type") ?? "").includes("text/html")) return;
  const csp = response.headers.get("Content-Security-Policy");
  if (!csp || !csp.includes("style-src 'self'")) return;
  let body: string;
  try {
    body = await response.clone().text();
  } catch (err) {
    console.warn("kit fallback style probe unreadable; serving without the style hash.", {
      exception: (err as Error)?.constructor?.name ?? "unknown",
    });
    return;
  }
  if (!isKitFallbackDocument(body)) return;
  response.headers.set("Content-Security-Policy", withKitFallbackStyleCsp(csp));
}

export function isSameOriginAllowed(request: Request, appUrl: string, url?: URL): boolean {
  const method = request.method.toUpperCase();
  let path: string;
  try {
    path = decodeRoutePath(new URL(request.url).pathname);
  } catch {
    return false;
  }
  if (!UNSAFE_METHODS.some((m) => m === method)) return true;
  const eventPath = url ? decodeRoutePath(url.pathname) : path;
  if (
    SAME_ORIGIN_EXEMPTIONS.some(
      ({ method: em, path: ep }) => em === method && ep === path && ep === eventPath,
    )
  ) {
    return true;
  }
  let expected: string | undefined;
  try {
    const url = new URL(appUrl);
    if (url.protocol === "https:" || url.protocol === "http:") expected = url.origin;
  } catch {}
  if (expected === undefined) return false;
  const origin = request.headers.get("origin") ?? undefined;
  if (origin !== undefined) return origin === expected;
  if (request.headers.get("sec-fetch-site") !== "same-origin") return false;
  try {
    return new URL(request.url).origin === expected;
  } catch {
    return false;
  }
}

function sameOriginRefusal(
  event: HookEventLike,
  appUrl: string,
  featuredImageHosts?: string,
): Response {
  const response = new Response(JSON.stringify({ error: "cross_origin" }), {
    status: 403,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store, private",
    },
  });
  return decorateKitResponse(response, event, appUrl, featuredImageHosts);
}

function renderMemberRead(
  event: HookEventLike,
  reads: MemberRead | undefined,
  deps: HookDispatchDeps,
  onRelease?: (response: Response) => void,
): Promise<Response> {
  return memberReadResponse(
    {
      method: event.request.method,
      route: event.route?.id ?? "unmatched",
      requestId: kitRequestId(event.locals),
    },
    () =>
      reads && typeof reads === "object" ? { ...reads, viewer: viewerOf(event.locals) } : undefined,
    async (entry) => {
      const sink = await deps.accessSink?.();
      if (!sink) throw new Error("no access-log sink");
      return sink(entry);
    },
    () => deps.resolve(event),
    (response) => {
      onRelease?.(response);
      return deps.afterMemberRead?.(event, response) ?? Promise.resolve();
    },
    () => endpointFailure(event.request, kitRequestId(event.locals), new Headers(), true),
  );
}

// An open page asks for these in the background and can abort them, which would lose a new session cookie.
const isBackgroundRefresh = (request: Request): boolean =>
  isLiveRefresh(request) || request.headers.get("x-two-island") === "attendees-live";

function releasedProfileConsumesJoinFlash(
  route: OwnedRoute,
  event: HookEventLike,
  response: Response,
): boolean {
  if (route.path !== "/profile" && route.path !== "/members/:user") return false;
  if (event.request.method !== "GET") return false;
  if (response.status !== 200) return false;
  if (!response.headers.get("content-type")?.includes("text/html")) return false;
  const flash = (event.locals as Partial<KitLocals> | undefined)?.joinResult;
  return flash === "added" || flash === "already_member";
}

function releasedEventDetailRenewsSession(
  route: OwnedRoute,
  event: HookEventLike,
  response: Response,
): boolean {
  if (route.path !== "/e/:key") return false;
  if (event.request.method !== "GET") return false;
  if (response.status !== 200 && response.status !== 403) return false;
  if (!response.headers.get("content-type")?.includes("text/html")) return false;
  if (isBackgroundRefresh(event.request)) return false;
  const locals = event.locals as Partial<KitLocals> | undefined;
  return locals?.status === "authenticated";
}

function releasedEventsPageRenewsSession(
  route: OwnedRoute,
  { request }: HookEventLike,
  response: Response,
): boolean {
  return (
    route.path === "/events" &&
    request.method === "GET" &&
    request.headers.has("cookie") &&
    request.headers.get("x-two-island") !== "events-calendar" &&
    response.status === 200 &&
    !!response.headers.get("content-type")?.includes("text/html")
  );
}

function releasedAdminRenewsSession(
  route: OwnedRoute,
  event: HookEventLike,
  response: Response,
): boolean {
  if (route.path !== "/admin" && !route.path.startsWith("/admin/")) return false;
  if (event.request.method !== "GET") return false;
  const redirect =
    (route.path === ADMIN_EVENT_CREATE_REDIRECT || route.path === ADMIN_EVENT_EDIT_REDIRECT) &&
    response.status === 301;
  const document =
    (response.status === 200 || response.status === 404) &&
    response.headers.get("content-type")?.includes("text/html");
  if (!redirect && !document) return false;
  const locals = event.locals as Partial<KitLocals> | undefined;
  return locals?.status === "authenticated" && locals.session?.moderator === true;
}

export async function dispatchHookRequest(
  event: HookEventLike,
  deps: HookDispatchDeps,
): Promise<Response> {
  return applySingleValidator(event.request, await dispatchOwnedRequest(event, deps));
}

async function dispatchOwnedRequest(
  event: HookEventLike,
  deps: HookDispatchDeps,
): Promise<Response> {
  if (!isTrustedRequest(deps.appUrl, event.request, event.url)) {
    return dispatchPublicFallback(event, deps, false);
  }
  const path = new URL(event.request.url).pathname;
  if (catalogNamespace(path)) {
    const method = event.request.method;
    const catalog =
      typeof __TWO_WEB_1033_COMPAT__ !== "undefined" && __TWO_WEB_1033_COMPAT__
        ? undefined
        : deps.catalog;
    const enabled =
      path === "/deals" || path === DEALS_MARKDOWN_PATH
        ? catalog?.deals === "true"
        : catalog?.games === "true" &&
          (path === "/games"
            ? catalog.index === "true"
            : (gameDetailOrShareSlugFromPath(path) ?? gameMarkdownSlugFromPath(path)));
    const requestId = requestReference(event.request);
    const read = !event.isDataRequest && (method === "GET" || method === "HEAD");
    if (!enabled || !read) {
      const { notFoundPage } = deps;
      const response =
        notFoundPage && read && event.request.headers.get("accept")?.includes("text/html")
          ? await brandedNotFoundFallback(event.request, () => notFoundPage(path))
          : catalogNotFound(event.request);
      return finishKitResponse(response, event, deps, requestId);
    }
    event.locals = { ...(event.locals as object), requestId };
    const rendered = await deps.resolve(event);
    const response = await finishKitResponse(rendered, event, deps, requestId);
    response.headers.set("Cache-Control", "no-store");
    if (response.status >= 400) response.headers.set("X-Robots-Tag", "noindex, nofollow");
    return response;
  }
  const { notFoundPage } = deps;
  if (
    notFoundPage &&
    !event.isDataRequest &&
    (event.request.method === "GET" || event.request.method === "HEAD")
  ) {
    const url = new URL(event.request.url);
    const path = url.pathname;
    if (path === "/members/" && isTrustedHost(deps.appUrl, [url.host])) {
      const started = performance.now();
      const requestId = requestReference(event.request);
      setReleaseMetadata(deps.versionMetadata);
      const response = await brandedNotFoundFallback(event.request, () => notFoundPage(path));
      const result = await finishKitResponse(response, event, deps, requestId);
      writeHttpRequestLog(event.request, requestId, path, result.status, started);
      return result;
    }
  }
  const admin = deps.admin;
  if (admin && admitsKitAdmin(event.request, event.url, event.isDataRequest, deps.appUrl)) {
    const queuePreview =
      event.route?.id === KIT_QUEUE_PREVIEW_ID &&
      decideRoute(event.request, [KIT_QUEUE_PREVIEW_ROUTE], event.url);
    const featuredLegacy = familyRouteFor(event, ROUTE_MANIFEST, [
      { flag: "true", routes: KIT_ADMIN_FEATURED_LEGACY_ROUTES },
    ]);
    if (featuredLegacy) {
      const started = performance.now();
      const requestId = requestReference(event.request);
      setReleaseMetadata(deps.versionMetadata);
      event.locals = { ...(event.locals as object), requestId };
      const response = await finishKitResponse(await deps.resolve(event), event, deps, requestId);
      writeHttpRequestLog(
        event.request,
        requestId,
        featuredLegacy.route.path,
        response.status,
        started,
      );
      return response;
    }
    const response = await dispatchKitAdminRequest(event, deps, admin, queuePreview || undefined);
    if (response) return response;
  }
  return dispatchFromManifest(
    event,
    deps,
    deps.manifest ??
      fixtureManifestFor({
        APP_URL: deps.appUrl,
        includeReconciliation: deps.fixtureAdminDashboard,
        includeAttendance:
          deps.fixtureAdminAttendance &&
          event.request.method === "GET" &&
          !event.isDataRequest &&
          decodeSinglePath(new URL(event.request.url).pathname) === ATTENDANCE_FIXTURE_PATH,
      }) ??
      ROUTE_MANIFEST,
  );
}

const KIT_ADMIN_READS = ROUTE_MANIFEST.filter(({ path }) => isInNamespace(path, "/admin")).map(
  (entry) => ({ ...entry, enabled: entry.method === "GET" && typeof entry.reads === "object" }),
);
const KIT_ADMIN_ENDPOINTS = [...KIT_ADMIN_OPS_ROUTES, ...KIT_AFFILIATE_PROGRAM_ROUTES, ...REVIEWS];

async function dispatchKitAdminRequest(
  event: HookEventLike,
  deps: HookDispatchDeps,
  { env, completeForm }: NonNullable<HookDispatchDeps["admin"]>,
  queuePreview?: OwnedRoute,
): Promise<Response | null> {
  const { request, url } = event;
  const endpoint = familyRouteFor(event, ROUTE_MANIFEST, [
    { flag: "true", routes: KIT_ADMIN_ENDPOINTS },
  ]);
  const routeId = event.route?.id ?? null;
  const decoded = decodeSinglePath(url.pathname);
  const legacyCreate = routeId === ADMIN_EVENT_CREATE_REDIRECT && decoded === routeId;
  const formPath =
    request.method === "POST" && decoded
      ? adminFormPath(decoded, legacyCreate ? "/admin/events/[key]" : routeId)
      : undefined;
  const page = decideRoute(request, KIT_ADMIN_READS, url);
  const read = page && routeId === page.path.replace(/:(\w+)/g, "[$1]") ? page : undefined;
  const route = queuePreview?.path ?? endpoint?.route.path ?? formPath ?? read?.path;
  if (!route) return null;

  const started = performance.now();
  const requestId = requestReference(request);
  setReleaseMetadata(deps.versionMetadata);
  const finish = async (response: Response) => {
    const referrerPolicy = response.headers.get("referrer-policy");
    const result = await finishKitResponse(
      privateAdminResponse(request, response),
      event,
      deps,
      requestId,
    );
    if (referrerPolicy) result.headers.set("referrer-policy", referrerPolicy);
    writeHttpRequestLog(request, requestId, route, result.status, started);
    return result;
  };
  if (!isSameOriginAllowed(request, env.APP_URL, url))
    return finish(await opsCrossOriginResponse(request, requestId));
  if (queuePreview || endpoint) {
    event.locals = { ...(event.locals as object), requestId };
    return finish(await deps.resolve(event));
  }
  const admission = await kitAdminAdmission(
    request,
    env,
    () => deps.sessionFor?.(event),
    requestId,
  );
  if (admission.kind === "refused") return finish(admission.response);
  event.locals = { ...(event.locals as object), ...admission.locals, requestId };
  if (read) {
    const result = await dispatchKitRequest(
      event,
      { ...deps, sessionFor: undefined },
      read,
      undefined,
      requestId,
    );
    writeHttpRequestLog(request, requestId, route, result.status, started);
    return privateAdminResponse(request, result);
  }

  if (formPath === ADMIN_EVENT_PUBLISH_FORM_PATH || formPath === ADMIN_EVENT_DUPLICATE_FORM_PATH) {
    Object.assign(event.locals as object, {
      runAdminEventEditorAction: () => fetchKitEventForm(request, env, admission.actor, requestId),
    });
    return finish(await deps.resolve(event));
  }
  if (formPath === ADMIN_EVENT_CANCEL_FORM_PATH) {
    Object.assign(event.locals as object, {
      runAdminCancel: () => fetchKitEventForm(request, env, admission.actor, requestId),
    });
    return finish(await deps.resolve(event));
  }
  const featuredAction = kitFeaturedAction(formPath);
  const submit = () => {
    if (featuredAction) {
      return fetchKitFeaturedAction(request, env, admission.actor, requestId);
    }
    return fetchKitEventForm(request, env, admission.actor, requestId);
  };
  if (isKitAdminRsvpForm(formPath)) {
    Object.assign(event.locals as object, { runAdminRsvpForm: submit });
    return finish(await deps.resolve(event));
  }
  if (featuredAction?.action === "unpublish" || featuredAction?.action === "delete") {
    Object.assign(event.locals as object, { runAdminFeaturedAction: submit });
    return finish(await deps.resolve(event));
  }
  if (legacyCreate || !usesKitDefaultAction(request)) return finish(await submit());
  let outcome: Promise<Response> | undefined;
  Object.assign(event.locals as object, {
    runAdminForm: async () => {
      outcome ??= submit();
      await outcome;
      return completeForm();
    },
  });
  const kit = await deps.resolve(event);
  if (!outcome) return finish(kit);
  await kit.body?.cancel();
  return finish(await outcome);
}

export function memberProtectedBoundaries(
  manifest: readonly OwnedRoute[] = ROUTE_MANIFEST,
): ProtectedPageBoundary[] {
  const boundaries: ProtectedPageBoundary[] = [];
  for (const entry of manifest) {
    if (
      !entry.enabled ||
      typeof entry.reads !== "object" ||
      isInNamespace(entry.path, "/admin") ||
      entry.reads.resource === "member"
    )
      continue;
    const dynamicIndex = entry.path.indexOf("/:");
    const wildcard = dynamicIndex !== -1;
    const prefix = wildcard ? entry.path.slice(0, dynamicIndex) : entry.path;
    if (!prefix) continue;
    const existing = boundaries.find((boundary) => boundary.prefix === prefix);
    if (existing) {
      if (wildcard) existing.wildcard = true;
      continue;
    }
    boundaries.push({ prefix, wildcard, access: entry.reads });
  }
  return boundaries;
}

const DEFAULT_PROTECTED_BOUNDARIES = memberProtectedBoundaries(ROUTE_MANIFEST);

async function dispatchPublicFallback(
  event: HookEventLike,
  deps: HookDispatchDeps,
  trusted: boolean,
): Promise<Response> {
  const { request } = event;
  const { publicEnv, notFoundPage } = deps;
  if (!publicEnv || !notFoundPage) {
    if (deps.resolveUnmatched) return deps.resolveUnmatched(request);
    throw new Error("Missing unmatched request handler");
  }
  const started = performance.now();
  const id = requestReference(request);
  const protectedPages = deps.manifest
    ? memberProtectedBoundaries(deps.manifest)
    : DEFAULT_PROTECTED_BOUNDARIES;
  const result = await fetchPublicFallback(
    request,
    publicEnv,
    id,
    trusted,
    notFoundPage,
    protectedPages,
  );
  setObservedRoute(request, result.path);
  // An auth data miss is not the callback. Apply credential and referrer
  // rules to the address the browser actually requested, including its query.
  const source =
    event.isDataRequest && isInNamespace(decodeRoutePath(event.url.pathname), "/auth")
      ? { ...event, url: new URL(request.url) }
      : event;
  const response = await finishKitResponse(result.response, source, deps, id);
  writeHttpRequestLog(request, id, result.path, response.status, started);
  return event.isDataRequest ? withErrorReference(request, response, id) : response;
}

// Kit may have no route ID for a malformed key, or strip a data suffix.
// Only the original request can distinguish a registered write from a miss.
async function dispatchUnmatched(event: HookEventLike, deps: HookDispatchDeps): Promise<Response> {
  const { request } = event;
  const target = matchEventWrite(request);
  if (!target) return dispatchPublicFallback(event, deps, true);
  const family = deps.apiFamilies?.find((f) => f.eventWrites?.kind === target.kind);
  const { notFoundPage } = deps;
  if (!family?.eventWrites || family.flag !== "true" || !notFoundPage)
    return dispatchPublicFallback(event, deps, true);

  const { env } = family.eventWrites;
  const route: KitApiRoute = target.route ?? {
    path: "unmatched",
    method: request.method,
    enabled: true,
    reads: "public",
  };
  const serve = async () => {
    if (target.route) return fetchKitEventWrite(request, env, kitRequestId(event.locals));
    if (
      env.ASSETS &&
      (request.method === "GET" || request.method === "HEAD") &&
      isPublicAssetPath(new URL(request.url).pathname)
    ) {
      const asset = await env.ASSETS.fetch(request);
      if (asset.status !== 404) return new Response(asset.body, asset);
    }
    return brandedNotFoundFallback(request, () => notFoundPage(target.path));
  };
  const response = await dispatchApiRequest(event, { ...deps, resolve: serve }, route, family);
  // The hook skips Kit data envelopes. This is the original HTTP refusal.
  return event.isDataRequest
    ? withErrorReference(request, response, requestReference(request))
    : response;
}

async function dispatchFromManifest(
  event: HookEventLike,
  deps: HookDispatchDeps,
  manifest: OwnedRoute[],
): Promise<Response> {
  // No page hydrates. The literal /hotzones/__data.json was itself an
  // unknown signal, unlike a data request beneath a signal.
  const route = decideRoute(
    event.request,
    manifest,
    event.isDataRequest ? new URL(event.request.url) : event.url,
  );
  if (event.isDataRequest && route?.path !== KIT_HOTZONE_SIGNAL_ROUTE.path)
    return dispatchUnmatched(event, deps);
  if (
    event.route?.id === ADMIN_EVENT_EDIT_REDIRECT_ID ||
    event.route?.id === ADMIN_EVENT_CREATE_REDIRECT ||
    route?.path === ADMIN_EVENT_CREATE_REDIRECT
  ) {
    return dispatchUnmatched(event, deps);
  }
  if (route && !eventMarkdownShadowsPage(event, route))
    return dispatchKitRequest(event, deps, route);
  const selection = familyRouteFor(event, manifest, deps.apiFamilies);
  if (!selection) {
    return (
      (await dispatchLegacySuffixRead(event, deps, manifest)) ?? dispatchUnmatched(event, deps)
    );
  }
  return dispatchApiRequest(event, deps, selection.route, selection.family);
}

async function dispatchApiRequest(
  event: HookEventLike,
  deps: HookDispatchDeps,
  apiRoute: KitApiRoute,
  family: KitApiFamily,
): Promise<Response> {
  const started = performance.now();
  setReleaseMetadata(deps.versionMetadata);
  const response = await dispatchKitRequest(event, deps, apiRoute, family);
  const requestId = kitRequestId(event.locals);
  if (requestId)
    writeHttpRequestLog(event.request, requestId, apiRoute.path, response.status, started);
  return response;
}

async function finishKitResponse(
  response: Response,
  event: HookEventLike,
  deps: HookDispatchDeps,
  requestId: string,
): Promise<Response> {
  response.headers.set("x-request-id", requestId);
  const decorated = decorateKitResponse(response, event, deps.appUrl, deps.featuredImageHosts);
  await allowlistKitFallbackStyle(decorated);
  return decorated;
}

function withResponseCookies(response: Response, cookies: string | readonly string[]): Response {
  const result = new Response(response.body, response);
  for (const cookie of typeof cookies === "string" ? [cookies] : cookies) {
    result.headers.append("set-cookie", cookie);
  }
  return result;
}

async function dispatchKitRequest(
  event: HookEventLike,
  deps: HookDispatchDeps,
  route: OwnedRoute,
  api?: KitApiFamily,
  assignedRequestId?: string,
): Promise<Response> {
  setObservedRoute(event.request, route.path);
  const requestId = assignedRequestId ?? requestReference(event.request);
  const priorLocals = (event.locals as Record<string, unknown> | undefined) ?? {};
  event.locals = { ...priorLocals, requestId };
  if (!isSameOriginAllowed(event.request, deps.appUrl, event.url)) {
    if (api?.crossOriginRefusal) {
      const refused = await api.crossOriginRefusal(event.request, requestId);
      return finishKitResponse(refused, event, deps, requestId);
    }
    const refused = sameOriginRefusal(event, deps.appUrl, deps.featuredImageHosts);
    refused.headers.set("x-request-id", requestId);
    return refused;
  }
  if (route.path === "/auth/recover") {
    if (event.isDataRequest || event.route?.id !== route.path || !deps.recoveryPage)
      return dispatchPublicFallback(event, deps, true);

    const started = performance.now();
    setReleaseMetadata(deps.versionMetadata);
    const response = await deps.recoveryPage(
      event.request,
      (recovery) => {
        event.locals = { ...priorLocals, requestId, recovery };
        return deps.resolve(event);
      },
      requestId,
    );
    const result = await finishKitResponse(response, event, deps, requestId);
    if (result.status !== 200 || !result.headers.get("content-type")?.includes("text/html"))
      result.headers.delete(KIT_RENDERER_HEADER);
    writeHttpRequestLog(event.request, requestId, route.path, result.status, started);
    return result;
  }
  if (route.path === KIT_HOTZONE_SIGNAL_ROUTE.path) {
    const season = new URL(event.request.url).searchParams.get("season");
    const refused = await refuseHotzone(
      event.request,
      parseSeasonParam(season) ? 404 : 400,
      requestId,
    );
    return finishKitResponse(refused, event, deps, requestId);
  }
  if (api && route.reads === "public") {
    return finishKitResponse(await deps.resolve(event), event, deps, requestId);
  }
  const restoredWrite = await readKitRestoredWrite(
    event.request,
    deps.sessionSecret,
    event.isDataRequest,
  );
  event.locals = { ...(event.locals as Record<string, unknown>), restoredWrite };
  const bridgeSession = async (): Promise<void> => {
    if (!deps.sessionFor) return;
    try {
      const bridged = await deps.sessionFor(event);
      const prior = (event.locals as Record<string, unknown> | undefined) ?? {};
      event.locals = { ...prior, ...bridged };
    } catch (err) {
      console.warn("kit session bridge unavailable; rendering without locals.", {
        exception: (err as Error)?.constructor?.name ?? "unknown",
      });
    }
  };
  // Native archive and list reads share the admission guard and anonymous cache.
  // The route id owns the branch (SvelteKit sets it before handle runs); the
  // manifest owns the Kit half above, so an unowned path never reaches either
  // wrapper.
  const isPastArchivePage = event.route?.id === "/events/past";
  const isEventsListPage = event.route?.id === "/events";
  const isHotzonesPage =
    event.route?.id === "/hotzones" || event.route?.id === "/hotzones/[signal]";
  const isEventDetailPage = event.route?.id === "/e/[key]";
  let response: Response;
  let releasedMemberResponse: Response | undefined;
  if (route.reads !== "public") {
    const reads = route.reads;
    if (isEventDetailPage && deps.eventDetail) {
      response = await deps.eventDetail(
        event.request,
        async () => {
          await bridgeSession();
          return renderMemberRead(event, reads, deps, (released) => {
            releasedMemberResponse = released;
          });
        },
        requestId,
      );
    } else {
      const session = bridgeSession();
      const viewer = () => session.then(() => liveViewer(event.locals));
      const [, homePanels] = await Promise.all([
        session,
        route.path === "/" ? deps.homePanelsFor?.(event.request, viewer()) : undefined,
      ]);
      if (homePanels) event.locals = { ...(event.locals as object), homePanels };
      response = await renderMemberRead(event, reads, deps, (released) => {
        releasedMemberResponse = released;
      });
    }
  } else if (isPastArchivePage && deps.pastArchive) {
    response = await deps.pastArchive(event.request, () => deps.resolve(event), requestId);
  } else if (isEventsListPage && deps.eventsPage) {
    response = await deps.eventsPage(event.request, () => deps.resolve(event), requestId);
  } else if (isHotzonesPage && deps.hotzones) {
    response = await deps.hotzones(event.request, () => deps.resolve(event), requestId);
  } else {
    response = await deps.resolve(event);
  }
  const locals = event.locals as Partial<KitLocals> | undefined;
  const renewHome =
    route.path === "/" &&
    response === releasedMemberResponse &&
    event.request.method === "GET" &&
    !event.isDataRequest &&
    !isBackgroundRefresh(event.request) &&
    response.status === 200 &&
    response.headers.get("content-type")?.includes("text/html") &&
    locals?.status === "authenticated";
  let releasedAccountDocument = false;
  if (
    deps.authStatusCookieFor &&
    event.request.method === "GET" &&
    response.status === 200 &&
    response.headers.get("content-type")?.includes("text/html") &&
    locals?.status === "authenticated"
  ) {
    let accountDocument = false;
    if (
      renewHome ||
      (response === releasedMemberResponse &&
        !isBackgroundRefresh(event.request) &&
        ["/e/:key", "/leaderboards/members", "/profile", "/members", "/members/:user"].includes(
          route.path,
        ))
    ) {
      const html = await response.clone().text();
      accountDocument =
        /<!doctype html>/i.test(html) && /<html[\s>]/i.test(html) && html.includes("</body>");
      if (accountDocument) {
        const headers = new Headers(response.headers);
        headers.delete("content-length");
        response = new Response(
          /<script\b[^>]*src="\/islands\/auth-status\.js"[^>]*>/.test(html)
            ? html
            : html.replace(
                "</body>",
                '<script src="/islands/auth-status.js" defer data-testid="auth-tab-sync"></script></body>',
              ),
          { status: response.status, headers },
        );
      }
    }
    releasedAccountDocument = accountDocument;
    const decodedPath = decodeRoutePath(event.url.pathname);
    const adminDocument = /^\/admin(?:\/|$)/.test(decodedPath) && locals.session?.moderator;
    const authStatusEvent =
      adminDocument && event.url.pathname !== decodedPath
        ? { ...event, url: new URL(decodedPath + event.url.search, event.url.origin) }
        : event;
    try {
      const cookie =
        accountDocument || adminDocument
          ? await deps.authStatusCookieFor(authStatusEvent, accountDocument)
          : null;
      if (cookie) response = withResponseCookies(response, cookie);
    } catch (err) {
      console.warn("kit auth-status probe unavailable; rendering without probe cookie.", {
        exception: (err as Error)?.constructor?.name ?? "unknown",
      });
    }
  }
  const documentRotationFor = releasedEventDetailRenewsSession(route, event, response)
    ? deps.eventDetailRotationFor
    : renewHome || releasedAccountDocument
      ? deps.homeRenewalFor
      : releasedEventsPageRenewsSession(route, event, response)
        ? deps.eventsRenewalFor
        : undefined;
  if (documentRotationFor) {
    try {
      const cookies = await documentRotationFor(event);
      if (cookies) response = withResponseCookies(response, cookies);
    } catch (err) {
      console.warn("kit document rotation unavailable; rendering without renewal.", {
        exception: (err as Error)?.constructor?.name ?? "unknown",
      });
    }
  }
  if (deps.adminRenewalFor && releasedAdminRenewsSession(route, event, response)) {
    try {
      const cookie = await deps.adminRenewalFor(event);
      if (cookie) response = withResponseCookies(response, cookie);
    } catch (err) {
      console.warn("kit admin renewal unavailable; rendering without renewal.", {
        exception: (err as Error)?.constructor?.name ?? "unknown",
      });
    }
  }
  if (releasedProfileConsumesJoinFlash(route, event, response)) {
    response = withResponseCookies(response, clearedCookieHeader(JOIN_RESULT_COOKIE));
  }
  if (
    response.status === 200 &&
    (response.headers.get("content-type")?.includes("text/html") || event.isDataRequest)
  ) {
    const vary = response.headers.get("vary");
    if (!vary?.split(",").some((name) => ["cookie", "*"].includes(name.trim().toLowerCase())))
      response.headers.set("vary", vary ? `${vary}, Cookie` : "Cookie");
    if (event.request.headers.has("cookie"))
      response.headers.set("cache-control", "private, no-store");
  }
  if (
    restoredWrite &&
    isKitNoticeDocument(event.request, event.isDataRequest) &&
    response.status === 200 &&
    response.headers.get("content-type")?.includes("text/html")
  ) {
    const html = await response.clone().text();
    if (
      /<!doctype html>/i.test(html) &&
      /<html[\s>]/i.test(html) &&
      html.includes("</body>") &&
      /<main\b[^>]*>[\s\S]*?<div role="status" tabindex="-1" data-testid="auth-error">You signed in again\. Your earlier changes were not saved\. Review and submit them again\.<\/div>/.test(
        html,
      )
    ) {
      response = withResponseCookies(response, clearedCookieHeader(EXPIRED_WRITE_COOKIE));
      response.headers.set("cache-control", "private, no-store");
      response.headers.delete("etag");
    }
  }
  if (!api) response = await negotiatedPageRefusal(event.request, response, requestId);
  return finishKitResponse(response, event, deps, requestId);
}

interface KitApiFamily {
  flag: string | undefined;
  routes: readonly KitApiRoute[];
  origin?: string;
  crossOriginRefusal?: (request: Request, requestId: string) => Response | Promise<Response>;
  eventWrites?: { kind: "rsvp" | "event"; env: Env };
  legacySuffix?: {
    path: string;
    keyFor: (request: Request, raw: string, decoded: string | null) => string | undefined;
    read: (request: Request, key: string, requestId: string) => Promise<Response | null>;
  };
}

export type KitDynamicRoute =
  | {
      id: string;
      encoding: "decoded";
      matches: (decoded: string, raw: string) => boolean;
      releaseReserved?: true;
    }
  | {
      id: string;
      encoding: "literal";
      literalReason: string;
      matches: (raw: string, decoded: string) => boolean;
    };

export interface KitApiRoute extends OwnedRoute {
  reads: RouteReads;
  dynamic?: KitDynamicRoute;
}

export const KIT_PUBLIC_TOOLS_FAMILY: KitApiFamily = {
  flag: "true",
  routes: [CROSSPLAY_PATH, PLANNER_PATH, "/tools/game-picker"].map((path) => ({
    method: "GET",
    path,
    enabled: true,
    reads: "public",
  })),
};

export function kitCoreOpsFamily(appUrl: string): KitApiFamily {
  return {
    flag: "true",
    origin: appUrl,
    routes: [
      KIT_UP_ROUTE,
      KIT_VERSION_ROUTE,
      KIT_DISCORD_SYNC_ROUTE,
      KIT_CSP_REPORTS_ROUTE,
      KIT_ALERT_PROBE_ROUTE,
      ...KIT_STAGING_VOICE_ROUTES,
    ],
  };
}

function eventMarkdownShadowsPage(event: HookEventLike, page: OwnedRoute): boolean {
  return page.path === "/e/:key" && event.route?.id === EVENT_MARKDOWN_ENDPOINT_ID;
}

async function dispatchLegacySuffixRead(
  event: HookEventLike,
  deps: HookDispatchDeps,
  manifest: OwnedRoute[],
): Promise<Response | undefined> {
  const { request } = event;
  if (
    (request.method !== "GET" && request.method !== "HEAD") ||
    event.isDataRequest ||
    !deps.apiFamilies?.some(({ flag, legacySuffix }) => flag === "true" && legacySuffix)
  )
    return;

  const { pathname } = new URL(request.url);
  const decoded = normalizePath(pathname, false);
  // Kit can call the hook with no route ID after a decoding failure. A
  // suffix registration still has to match the original request path.
  const path = decoded ?? decodeRoutePath(pathname);
  if (isReservedPath(path) || path.endsWith(DATA_SUFFIX) || isInNamespace(path, KIT_ASSET_ROOT)) {
    return;
  }
  let selected: { route: NonNullable<KitApiFamily["legacySuffix"]>; key: string } | undefined;
  for (const { flag, legacySuffix } of deps.apiFamilies) {
    if (flag !== "true" || !legacySuffix) continue;
    const key = legacySuffix.keyFor(request, pathname, decoded);
    if (key === undefined) continue;
    if (selected) return;
    selected = { route: legacySuffix, key };
  }
  if (!selected) return;
  const { route, key } = selected;
  const overlaps = (entry: OwnedRoute) =>
    entry.method.toUpperCase() === "GET" &&
    matchPattern(entry.path, path) &&
    !(route.path === EVENT_MARKDOWN_PATH && entry.path === "/e/:key");
  if (manifest.some(overlaps) || ROUTE_MANIFEST.some(overlaps)) return;

  const started = performance.now();
  setReleaseMetadata(deps.versionMetadata);
  const requestId = requestReference(request);
  const response = await route.read(request, key, requestId);
  if (!response) return;
  const decorated = await finishKitResponse(response, event, deps, requestId);
  writeHttpRequestLog(request, requestId, route.path, decorated.status, started);
  return decorated;
}

// Host admission already checked both authorities. Read-only health probes
// also run on the site's other HTTPS ports. Keep writes bound to the exact origin.
function matchesOpsOrigin(url: URL, expected: string, method: string, path: string) {
  if (url.origin === expected) return true;
  return (
    method === "GET" &&
    (path === KIT_UP_ROUTE.path || path === KIT_VERSION_ROUTE.path) &&
    url.protocol === "https:" &&
    url.port !== "" &&
    `https://${url.hostname}` === expected
  );
}

function familyRouteFor(
  event: HookEventLike,
  manifest: OwnedRoute[],
  families: readonly KitApiFamily[] | undefined,
): { route: KitApiRoute; family: KitApiFamily } | undefined {
  const id = event.route?.id;
  if (!id || event.isDataRequest || !families?.some(({ flag }) => flag === "true"))
    return undefined;
  // Kit may strip the data suffix from event.url. Match the original request.
  const requested = new URL(event.request.url);
  const { origin, pathname } = requested;
  const decoded = normalizePath(pathname, false);
  if (!decoded || decoded.endsWith(DATA_SUFFIX) || isInNamespace(decoded, KIT_ASSET_ROOT))
    return undefined;

  const method = event.request.method === "HEAD" ? "GET" : event.request.method;
  let selected: { route: KitApiRoute; family: KitApiFamily } | undefined;
  for (const family of families) {
    if (family.flag !== "true") continue;
    if (
      family.origin !== undefined &&
      (!matchesOpsOrigin(requested, family.origin, method, decoded) ||
        event.url.origin !== origin ||
        event.url.pathname !== pathname)
    ) {
      continue;
    }
    for (const route of family.routes) {
      if (route.method !== method && !(route.dynamic && route.method === "*")) continue;
      if (route.dynamic) {
        if (id !== route.dynamic.id) continue;
        if (route.dynamic.encoding === "decoded") {
          if (
            (isReservedPath(decoded) && !route.dynamic.releaseReserved) ||
            !matchPattern(route.path, decoded) ||
            !route.dynamic.matches(decoded, pathname)
          )
            continue;
        } else {
          if (isReservedPath(decoded) || !route.dynamic.matches(pathname, decoded)) continue;
        }
      } else {
        if (
          id !== decoded ||
          route.path !== decoded ||
          decoded.includes("[") ||
          decoded.includes(":") ||
          decoded.includes("%")
        )
          continue;
      }
      if (selected) return undefined;
      selected = { route, family };
    }
  }
  if (!selected) return undefined;
  const { route } = selected;
  const overlaps = (entry: OwnedRoute) =>
    entry.method.toUpperCase() === method &&
    matchPattern(entry.path, decoded) &&
    !(route.path === EVENT_MARKDOWN_PATH && eventMarkdownShadowsPage(event, entry));
  if (manifest.some(overlaps) || ROUTE_MANIFEST.some(overlaps)) return undefined;
  if (route.dynamic) return route.enabled ? selected : undefined;
  return enabledRouteFor({ method: event.request.method, path: decoded }, [route], {
    reservedReleases: [route],
  })
    ? selected
    : undefined;
}
