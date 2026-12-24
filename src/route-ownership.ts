import {
  catalogNamespace,
  catalogNotFound,
  DEALS_MARKDOWN_PATH,
  gameDetailOrShareSlugFromPath,
  gameMarkdownSlugFromPath,
} from "./games/routes";

import { Context } from "hono";
import { deleteCookie } from "hono/cookie";
import {
  EVENT_MARKDOWN_ENDPOINT_ID,
  EVENT_MARKDOWN_PATH,
} from "./ai-friendly/kit-event-markdown-routes";
import type { AccessSink } from "./access-log";
import { KIT_ALERT_PROBE_ROUTE } from "./alert-probe";
import { CROSSPLAY_PATH } from "./crossplay";
import {
  isContentLeafPath,
  isKitFallbackDocument,
  robotsTagFor,
  securityHeadersFor,
  withKitFallbackStyleCsp,
} from "./headers";
import { STAGING_APP_URL } from "./qa";
import { KIT_STAGING_VOICE_ROUTES } from "./probes/staging-voice-move";
import { requestReference, setObservedRoute, writeHttpRequestLog } from "./request-log";
import { setReleaseMetadata } from "./release-tag";
import { withStreamedBody } from "./html-stream";
import { applySingleValidator } from "./http/conditional";
import { brandedNotFoundFallback } from "./http/not-found";
import { decodeRoutePath } from "./http/path";
import { PRODUCTION_APEX } from "./http/robots";
import { EVENTS_CALENDAR_ISLAND } from "./islands/contracts-calendar";
import { KIT_HOTZONE_SIGNAL_ROUTE } from "./hotzones/kit-signal-route";
import { refuseHotzone } from "./hotzones/refusal";
import { parseSeasonParam } from "./hotzones/season";
import { transformContentLeafChunk } from "./kit-content-chunk";
import { KIT_CSP_REPORTS_ROUTE } from "./kit-csp-reports-fetch";
import type { KitHomePanels } from "./kit-home-panels";
import type { KitLocals } from "./kit-session";
import type { RecoveryRender } from "./recovery-outcome";
import { isKitNoticeDocument, readKitRestoredWrite } from "./kit-restored-write";
import { EXPIRED_WRITE_COOKIE } from "./write-recovery";
import { type MemberRead, memberReadResponse } from "./member-reads";
import { JOIN_RESULT_COOKIE, deleteOpts } from "./return-journey";
import { SAME_ORIGIN_EXEMPTIONS, UNSAFE_METHODS, sameOrigin } from "./same-origin";
import { STAGING_STATIC_DOCUMENT_READY } from "./kit-staging-static";
import { isPrivacyEdgeRender } from "./privacy-edge-render";
import { PRIVACY_DOCUMENT } from "./privacy-edge-request";
import { isTrustedHost } from "./trust-hosts";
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
import type { RenderTransitionRefusal } from "./admin/error-pages";
import type { RenderEventEditorRefusal } from "./admin/event-editor-refusal";
import { fetchKitEventForm } from "./admin/event-form";
import { fetchKitFeaturedAction } from "./admin/featured-actions";
import { KIT_AFFILIATE_PROGRAM_ROUTES } from "./admin/kit-affiliate-programs";
import { KIT_GAME_REVIEW_ADMIN_ROUTES as REVIEWS } from "./admin/kit-game-reviews";
import { KIT_ADMIN_FEATURED_LEGACY_ROUTES } from "./admin/kit-featured-legacy-routes";
import type { Env } from "./env";
import { PLANNER_PATH } from "./timezone-planner";
import { KIT_UP_ROUTE } from "./up-response";
import { KIT_VERSION_ROUTE } from "./version";
import { KIT_DISCORD_SYNC_ROUTE } from "./leaderboards/discord-sync";

export type RouteOwner = "kit" | "hono";

export type RouteReads = "public" | MemberRead;

export interface OwnedRoute {
  method: string;
  path: string;
  enabled: boolean;
  reads?: RouteReads;
  documentGetOnly?: true;
}

export interface RouteDecision {
  method: string;
  path: string;
}

const ADMIN_EVENT_CREATE_REDIRECT = "/admin/events/create";
const ADMIN_EVENT_EDIT_REDIRECT = "/admin/events/:key/edit";
const ADMIN_EVENT_EDIT_REDIRECT_ID = "/admin/events/[key]/edit";
const PROFILE_READ: OwnedRoute = {
  method: "GET",
  path: "/profile",
  enabled: false,
  reads: { resource: "profile", action: "view", route: "profile" },
};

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
  { method: "GET", path: "/privacy", enabled: false, reads: "public" },
  { method: "GET", path: "/rules", enabled: false, reads: "public" },
  { method: "GET", path: "/faq", enabled: true, reads: "public" },
  { method: "GET", path: "/join", enabled: true, reads: "public" },
  {
    method: "GET",
    path: "/admin",
    enabled: false,
    reads: { resource: "dashboard", action: "view", route: "admin.dashboard" },
  },
  {
    method: "GET",
    path: "/admin/featured",
    enabled: false,
    reads: { resource: "featured_contents", action: "list", route: "admin.featured.index" },
  },
  {
    method: "GET",
    path: "/admin/featured/new",
    enabled: false,
    reads: { resource: "featured_contents", action: "view", route: "admin.featured.create" },
  },
  {
    method: "GET",
    path: "/admin/featured/:id",
    enabled: false,
    reads: { resource: "featured_contents", action: "view", route: "admin.featured.edit" },
  },
  {
    method: "GET",
    path: "/admin/activity-log",
    enabled: false,
    reads: { resource: "activity_log", action: "list", route: "admin.activity-log.index" },
  },
  {
    method: "GET",
    path: "/admin/events",
    enabled: false,
    reads: { resource: "events", action: "list", route: "admin.events.index" },
  },
  {
    method: "GET",
    path: "/admin/events/new",
    enabled: false,
    reads: { resource: "events", action: "view", route: "admin.events.create" },
  },
  {
    method: "GET",
    path: "/admin/events/create",
    enabled: false,
    reads: { resource: "events", action: "view", route: "admin.events.legacy-create" },
  },
  {
    method: "GET",
    path: "/admin/events/:key",
    enabled: false,
    reads: { resource: "events", action: "view", route: "admin.events.edit" },
  },
  {
    method: "GET",
    path: "/admin/events/:key/edit",
    enabled: false,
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
  PROFILE_READ,
  {
    method: "GET",
    path: "/members/:user",
    enabled: false,
    reads: { resource: "profile", action: "view", route: "profiles.show" },
  },
  { method: "GET", path: "/hotzones", enabled: true, reads: "public" },
  { method: "GET", path: "/hotzones/joins", enabled: true, reads: "public" },
  { method: "GET", path: "/hotzones/voice", enabled: true, reads: "public" },
  { method: "GET", path: "/hotzones/games", enabled: true, reads: "public" },
  {
    method: "GET",
    path: "/leaderboards/members",
    enabled: true,
    reads: { resource: "leaderboard", action: "list", route: "leaderboards.members" },
  },
  {
    method: "GET",
    path: "/e/:key",
    enabled: false,
    reads: { resource: "member", action: "list", route: "events.page" },
  },
];

const ATTENDANCE_FIXTURE_PATH = "/admin/attendance";

export function fixtureManifestFor(env: {
  APP_URL?: string;
  KIT_PARITY_FIXTURE_MEMBER_BOARD?: string;
  KIT_PARITY_FIXTURE_EVENT_DETAIL?: string;
  KIT_PARITY_FIXTURE_JOIN?: string;
  KIT_PARITY_FIXTURE_ADMIN_DASHBOARD?: string;
  includeReconciliation?: boolean;
  includeAttendance?: boolean;
}): OwnedRoute[] | undefined {
  const wantBoard = env.KIT_PARITY_FIXTURE_MEMBER_BOARD === "true";
  const wantDetail = env.KIT_PARITY_FIXTURE_EVENT_DETAIL === "true";
  const wantJoin = env.KIT_PARITY_FIXTURE_JOIN === "true";
  const wantDashboard = env.KIT_PARITY_FIXTURE_ADMIN_DASHBOARD === "true";
  const wantReconciliation = env.includeReconciliation === true;
  const wantAttendance = env.includeAttendance === true;
  if (
    !wantBoard &&
    !wantDetail &&
    !wantJoin &&
    !wantDashboard &&
    !wantReconciliation &&
    !wantAttendance
  )
    return undefined;
  let app: URL;
  try {
    app = new URL(env.APP_URL ?? "");
  } catch {
    return undefined;
  }
  if (app.protocol !== "http:") return undefined;
  // URL keeps the brackets on an IPv6 hostname ("[::1]").
  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(app.hostname)) return undefined;
  const routes = ROUTE_MANIFEST.map((entry) => {
    if (wantBoard && entry.method === "GET" && entry.path === "/leaderboards/members")
      return { ...entry, enabled: true };
    if (wantDetail && entry.method === "GET" && entry.path === "/e/:key")
      return { ...entry, enabled: true };
    if (wantJoin && entry.method === "GET" && ["/join", "/auth/recover"].includes(entry.path))
      return { ...entry, enabled: true };
    if (wantDashboard && entry.method === "GET" && entry.path === "/admin")
      return { ...entry, enabled: true };
    return entry;
  });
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

export function stagingManifestFor(
  env: {
    APP_URL?: string;
    KIT_ROUTE_ARCHIVE?: string;
    KIT_ROUTE_STATIC?: string;
    KIT_ROUTE_EVENTS?: string;
    KIT_ROUTE_HOME?: string;
    KIT_ROUTE_JOIN?: string;
  },
  routes: OwnedRoute[] = ROUTE_MANIFEST,
  staticDocumentReady = STAGING_STATIC_DOCUMENT_READY,
): OwnedRoute[] | undefined {
  let app: URL | undefined;
  try {
    app = new URL(env.APP_URL ?? "");
  } catch {
    app = undefined;
  }
  const hasRolloutFlags =
    env.KIT_ROUTE_ARCHIVE !== undefined ||
    env.KIT_ROUTE_STATIC !== undefined ||
    env.KIT_ROUTE_EVENTS !== undefined ||
    env.KIT_ROUTE_HOME !== undefined ||
    env.KIT_ROUTE_JOIN !== undefined;
  if (app?.hostname !== new URL(STAGING_APP_URL).hostname && !hasRolloutFlags) return undefined;

  const archiveEnabled = env.APP_URL === STAGING_APP_URL && env.KIT_ROUTE_ARCHIVE === "true";
  const staticEnabled = archiveEnabled && env.KIT_ROUTE_STATIC === "true";
  const eventsEnabled = env.APP_URL === STAGING_APP_URL && env.KIT_ROUTE_EVENTS === "true";
  const homeEnabled = env.APP_URL === STAGING_APP_URL && env.KIT_ROUTE_HOME === "true";
  const joinEnabled = env.APP_URL === STAGING_APP_URL && env.KIT_ROUTE_JOIN === "true";
  return routes.map((entry) => {
    const documentReady = staticDocumentReady.get(entry.path);
    if (entry.method === "GET" && documentReady !== undefined) {
      return {
        ...entry,
        enabled: staticEnabled && entry.reads === "public" && documentReady,
        documentGetOnly: true,
      };
    }
    const familyEnabled =
      entry.method === "GET" &&
      ((entry.path === "/events" && eventsEnabled) ||
        (entry.path === "/" && homeEnabled) ||
        (entry.path === "/join" && joinEnabled) ||
        (entry.path === "/events/past" && archiveEnabled) ||
        ((entry.path === "/about" || entry.path === "/faq") && staticEnabled));
    return { ...entry, enabled: entry.enabled && familyEnabled };
  });
}

const PRODUCTION_APP_URL = `https://${PRODUCTION_APEX}`;
const ISOLATED_CUTOVER_ORIGIN =
  /^https:\/\/two-web-kit-cutover-proof-[1-9]\d{0,14}-[1-9]\d{0,14}\.[a-z0-9][a-z0-9-]{0,62}\.workers\.dev$/;
const PRODUCTION_DOCUMENT_VARY = [
  "X-Two-Island",
  "Sec-Fetch-Dest",
  "Sec-Fetch-Mode",
  "Sec-Fetch-Site",
  "Purpose",
  "Sec-Purpose",
  "X-Moz",
];
type ProductionRollout = Pick<
  HookDispatchDeps,
  "appUrl" | "kitRouteArchive" | "kitRouteStatic" | "kitRouteEmberPages"
>;

function emberDocumentPath(url: URL, deps: ProductionRollout): boolean {
  return (
    deps.kitRouteEmberPages === "true" &&
    deps.appUrl === url.origin &&
    (url.origin === PRODUCTION_APP_URL || ISOLATED_CUTOVER_ORIGIN.test(url.origin)) &&
    (url.pathname === "/" || url.pathname === "/events" || url.pathname === "/join")
  );
}

function isProductionRolloutPath(url: URL, deps: ProductionRollout): boolean {
  if (emberDocumentPath(url, deps)) return true;
  return (
    deps.appUrl === PRODUCTION_APP_URL &&
    url.origin === PRODUCTION_APP_URL &&
    deps.kitRouteArchive === "true" &&
    (url.pathname === "/events/past" ||
      (deps.kitRouteStatic === "true" && (url.pathname === "/about" || url.pathname === "/faq")))
  );
}

export function productionManifestFor(
  event: Pick<HookEventLike, "request" | "url" | "isDataRequest">,
  deps: ProductionRollout,
  routes: OwnedRoute[] = ROUTE_MANIFEST,
): OwnedRoute[] | undefined {
  const requestUrl = new URL(event.request.url);
  const onApex = requestUrl.hostname === PRODUCTION_APEX || event.url.hostname === PRODUCTION_APEX;
  const cutoverProof = [requestUrl.origin, event.url.origin, deps.appUrl ?? ""].some((origin) =>
    ISOLATED_CUTOVER_ORIGIN.test(origin),
  );
  if (!onApex && !cutoverProof) {
    return undefined;
  }
  const fetchSite = event.request.headers.get("sec-fetch-site");
  const calendarFragment =
    requestUrl.pathname === "/events" &&
    emberDocumentPath(requestUrl, deps) &&
    event.request.method === "GET" &&
    !event.isDataRequest &&
    (fetchSite === null || fetchSite === "same-origin") &&
    event.request.headers.get("x-two-island") === EVENTS_CALENDAR_ISLAND;
  if (
    (onApex && requestUrl.origin !== PRODUCTION_APP_URL) ||
    !isProductionRolloutPath(requestUrl, deps) ||
    event.url.origin !== requestUrl.origin ||
    event.url.pathname !== requestUrl.pathname ||
    (!calendarFragment && !isKitNoticeDocument(event.request, event.isDataRequest)) ||
    // Older Firefox sends X-Moz: prefetch without Fetch Metadata.
    /(?:^|,)\s*prefetch\s*(?:,|$)/i.test(event.request.headers.get("x-moz") ?? "")
  ) {
    return [];
  }
  return routes
    .filter((entry) => entry.method === "GET" && entry.path === requestUrl.pathname)
    .map((entry) => ({
      ...entry,
      enabled:
        entry.enabled &&
        (entry.path === "/"
          ? entry.reads !== "public" &&
            entry.reads?.resource === "member" &&
            entry.reads.action === "list" &&
            entry.reads.route === "home"
          : entry.reads === "public"),
    }));
}

export const KIT_RENDERER_HEADER = "x-two-renderer";
export const KIT_RENDERER_VALUE = "kit";

const RESERVED_API_ROOT = "/api";
const RESERVED_EXACT = new Set(["/up", "/version", "/csp-reports"]);
// Adapter assets normally bypass the hook. Keep any that reach it on Hono's
// host-guarded ASSETS branch, even when a caller opts into reservation release.
const KIT_ASSET_ROOT = "/_app";

// Kit data requests carry the page path with this suffix; ownership follows
// the underlying page, with or without CSR.
const DATA_SUFFIX = "/__data.json";

// Kit 3.0.0 routes on decode_pathname (respond.js:299): split on %25 to
// avoid double-decoding, decodeURI each piece. Malformed sequences fail
// closed to Hono, never to Kit.
function decodeKitPath(path: string): string | null {
  try {
    return path.split("%25").map(decodeURI).join("%25");
  } catch {
    return null;
  }
}

function normalizePath(path: string, stripData = true): string | null {
  const withoutData =
    stripData && path.endsWith(DATA_SUFFIX) ? path.slice(0, -DATA_SUFFIX.length) : path;
  const decoded = decodeKitPath(withoutData);
  if (decoded === null) return null;
  // An encoded data suffix (%5F is "_") decodes into the suffix; strip again
  // so /events/past/%5F%5Fdata.json follows its page like the literal form.
  const base =
    stripData && decoded.endsWith(DATA_SUFFIX) ? decoded.slice(0, -DATA_SUFFIX.length) : decoded;
  // Hono treats non-root trailing-slash variants as distinct paths.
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
    originalUrl,
    reservedReleases,
  }: {
    stripData?: boolean;
    originalUrl?: string;
    reservedReleases?: readonly RouteDecision[];
  } = {},
): OwnedRoute | undefined {
  const normalized = normalizePath(decision.path, stripData);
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
  if (best.documentGetOnly) {
    const documentUrl = originalUrl ? new URL(originalUrl) : undefined;
    if (documentUrl && documentUrl.origin !== STAGING_APP_URL) return undefined;
    if (upper !== "GET" || (documentUrl?.pathname ?? decision.path) !== best.path) return undefined;
  }
  return best;
}

export function resolveRouteOwner(
  decision: RouteDecision,
  manifest: OwnedRoute[] = ROUTE_MANIFEST,
  reservedReleases?: readonly RouteDecision[],
): RouteOwner {
  return enabledRouteFor(decision, manifest, { reservedReleases }) ? "kit" : "hono";
}

export function decideRoute(request: Request, manifest: OwnedRoute[] = ROUTE_MANIFEST, url?: URL) {
  // Kit has already stripped a literal data suffix from event.url. Do not
  // strip again: an encoded suffix is not a Kit data request.
  return enabledRouteFor(
    { method: request.method, path: (url ?? new URL(request.url)).pathname },
    manifest,
    { stripData: !url, originalUrl: request.url },
  );
}

export function decideOwner(request: Request, manifest: OwnedRoute[] = ROUTE_MANIFEST): RouteOwner {
  return decideRoute(request, manifest) ? "kit" : "hono";
}

function viewerOf(locals: unknown): string | null {
  const bridged = locals as Partial<KitLocals> | undefined;
  return bridged?.status === "authenticated" ? (bridged.session?.userId ?? null) : null;
}

function kitRequestId(locals: unknown): string | undefined {
  const id = (locals as { requestId?: unknown } | undefined)?.requestId;
  return typeof id === "string" ? id : undefined;
}

export const HONO_FALLBACK_ROUTE_ID = "/[...path]";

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
  kitRouteArchive?: string;
  kitRouteStatic?: string;
  kitRouteEvents?: string;
  kitRouteHome?: string;
  kitRouteJoin?: string;
  kitRouteEmberPages?: string;
  membersNotFound?: {
    flag: string | undefined;
    render: (path: string) => Promise<string>;
  };
  featuredImageHosts?: string;
  honoFetch: (request: Request) => Promise<Response>;
  resolve: (event: HookEventLike, opts?: KitResolveOptions) => Promise<Response>;
  manifest?: OwnedRoute[];
  fixtureMemberBoard?: boolean;
  fixtureEventDetail?: boolean;
  fixtureJoin?: boolean;
  recoveryPage?: (request: Request, render: RecoveryRender, requestId: string) => Promise<Response>;
  fixtureAdminDashboard?: boolean;
  fixtureAdminAttendance?: boolean;
  steamLinkingEnabled?: boolean;
  sessionFor?: (event: HookEventLike) => Promise<KitLocals>;
  homePanelsFor?: (request: Request) => Promise<KitHomePanels>;
  homeRenewalFor?: (event: HookEventLike) => Promise<string | null>;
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
  // Kit sends a bare `text/html`; Hono's c.html() names the charset.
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
  );
}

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
  if (event.request.headers.get("x-two-island") === "attendees-live") return false;
  const locals = event.locals as Partial<KitLocals> | undefined;
  return locals?.status === "authenticated";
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
  let response = await dispatchOwnedRequest(event, deps);
  if (
    (event.request.method === "GET" || event.request.method === "HEAD") &&
    isProductionRolloutPath(new URL(event.request.url), deps)
  ) {
    const headers = new Headers(response.headers);
    headers.set("cache-control", "private, no-store");
    const vary = headers.get("vary")?.toLowerCase().split(/,\s*/) ?? [];
    if (!vary.includes("*")) {
      for (const name of PRODUCTION_DOCUMENT_VARY) {
        if (!vary.includes(name.toLowerCase())) headers.append("vary", name);
      }
    }
    response = new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
  return applySingleValidator(event.request, response);
}

// Kit ignores a page's `csr = false` when its load throws, then the CSP blocks the start script.
function withoutKitClient(response: Response): Response {
  return new HTMLRewriter()
    .on('link[rel="modulepreload"], script:not([src])', {
      element(element) {
        element.remove();
      },
    })
    .transform(response);
}

async function dispatchOwnedRequest(
  event: HookEventLike,
  deps: HookDispatchDeps,
): Promise<Response> {
  if (!isTrustedHost(deps.appUrl, [event.request.headers.get("host"), event.url.host])) {
    return deps.honoFetch(event.request);
  }
  if (
    isPrivacyEdgeRender(event.request) &&
    event.route?.id === PRIVACY_DOCUMENT &&
    !event.isDataRequest
  ) {
    return dispatchKitRequest(event, deps, {
      method: "GET",
      path: PRIVACY_DOCUMENT,
      enabled: true,
      reads: "public",
    });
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
    if (!enabled || event.isDataRequest || (method !== "GET" && method !== "HEAD")) {
      return finishKitResponse(catalogNotFound(event.request), event, deps, requestId);
    }
    event.locals = { ...(event.locals as object), requestId };
    const rendered = await deps.resolve(event);
    const missingGame = rendered.status === 404 && event.route?.id === "/games/[slug]";
    const page = missingGame ? withoutKitClient(rendered) : rendered;
    const response = await finishKitResponse(page, event, deps, requestId);
    response.headers.set("Cache-Control", "no-store");
    if (response.status >= 400) response.headers.set("X-Robots-Tag", "noindex, nofollow");
    return response;
  }
  const members = deps.membersNotFound;
  if (
    members?.flag === "true" &&
    !event.isDataRequest &&
    (event.request.method === "GET" || event.request.method === "HEAD")
  ) {
    const url = new URL(event.request.url);
    const path = url.pathname;
    if ((path === "/members" || path === "/members/") && isTrustedHost(deps.appUrl, [url.host])) {
      const started = performance.now();
      const requestId = requestReference(event.request);
      setReleaseMetadata(deps.versionMetadata);
      const response = await brandedNotFoundFallback(event.request, () => members.render(path));
      const result = await finishKitResponse(response, event, deps, requestId);
      writeHttpRequestLog(event.request, requestId, path, result.status, started);
      return result;
    }
  }
  const admin = deps.admin;
  const queuePreview =
    admin &&
    event.request.method === "GET" &&
    event.route?.id === KIT_QUEUE_PREVIEW_ID &&
    admitsKitAdmin(
      event.request,
      event.url,
      event.isDataRequest,
      deps.appUrl,
      admin.env.KIT_ROUTE_ADMIN_QUEUE_PREVIEW,
    ) &&
    decideRoute(event.request, [KIT_QUEUE_PREVIEW_ROUTE], event.url);
  if (
    admin &&
    (queuePreview ||
      admitsKitAdmin(
        event.request,
        event.url,
        event.isDataRequest,
        deps.appUrl,
        admin.env.KIT_ROUTE_ADMIN,
        deps.kitRouteEmberPages === "true" &&
          (deps.appUrl === PRODUCTION_APP_URL || ISOLATED_CUTOVER_ORIGIN.test(deps.appUrl)),
      ))
  ) {
    const featuredLegacy = familyRouteFor(event, ROUTE_MANIFEST, [
      { flag: admin.env.KIT_ROUTE_ADMIN, routes: KIT_ADMIN_FEATURED_LEGACY_ROUTES },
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
      productionManifestFor(event, deps) ??
      fixtureManifestFor({
        APP_URL: deps.appUrl,
        KIT_PARITY_FIXTURE_MEMBER_BOARD: deps.fixtureMemberBoard ? "true" : undefined,
        KIT_PARITY_FIXTURE_EVENT_DETAIL: deps.fixtureEventDetail ? "true" : undefined,
        KIT_PARITY_FIXTURE_JOIN: deps.fixtureJoin ? "true" : undefined,
        includeReconciliation: deps.fixtureAdminDashboard,
        includeAttendance:
          deps.fixtureAdminAttendance &&
          event.request.method === "GET" &&
          !event.isDataRequest &&
          new URL(event.request.url).pathname === ATTENDANCE_FIXTURE_PATH,
        // Use the original URL: Kit strips the data suffix from event.url.
        KIT_PARITY_FIXTURE_ADMIN_DASHBOARD:
          deps.fixtureAdminDashboard &&
          event.request.method === "GET" &&
          new URL(event.request.url).pathname === "/admin"
            ? "true"
            : undefined,
      }) ??
      stagingManifestFor({
        APP_URL: deps.appUrl,
        KIT_ROUTE_ARCHIVE: deps.kitRouteArchive,
        KIT_ROUTE_STATIC: deps.kitRouteStatic,
        KIT_ROUTE_EVENTS: deps.kitRouteEvents,
        KIT_ROUTE_HOME: deps.kitRouteHome,
        KIT_ROUTE_JOIN: deps.kitRouteJoin,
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
    { flag: env.KIT_ROUTE_ADMIN, routes: KIT_ADMIN_ENDPOINTS },
  ]);
  const routeId = event.route?.id ?? null;
  const legacyCreate = routeId === ADMIN_EVENT_CREATE_REDIRECT && url.pathname === routeId;
  const formPath =
    request.method === "POST"
      ? adminFormPath(url.pathname, legacyCreate ? "/admin/events/[key]" : routeId)
      : undefined;
  const page = decideRoute(request, KIT_ADMIN_READS, url);
  const read = page && routeId === page.path.replace(/:(\w+)/g, "[$1]") ? page : undefined;
  const route = queuePreview?.path ?? endpoint?.route.path ?? formPath ?? read?.path;
  if (!route) return null;

  const started = performance.now();
  const requestId = requestReference(request);
  setReleaseMetadata(deps.versionMetadata);
  const context = new Context<{ Bindings: Env }>(request, { env, path: url.pathname });
  context.set("requestId", requestId);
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
  const originRefused = await sameOrigin(context, async () => {});
  if (originRefused) return finish(originRefused);
  if (queuePreview || endpoint) {
    event.locals = { ...(event.locals as object), requestId };
    return finish(await deps.resolve(event));
  }
  const admission = await kitAdminAdmission(context, () => deps.sessionFor?.(event));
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
      runAdminEventEditorAction: (renderRefusal: RenderEventEditorRefusal) =>
        fetchKitEventForm(request, env, admission.actor, requestId, { editor: renderRefusal }),
    });
    return finish(await deps.resolve(event));
  }
  if (formPath === ADMIN_EVENT_CANCEL_FORM_PATH) {
    Object.assign(event.locals as object, {
      runAdminCancel: (renderRefusal: RenderTransitionRefusal) =>
        fetchKitEventForm(request, env, admission.actor, requestId, { cancel: renderRefusal }),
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

async function dispatchFromManifest(
  event: HookEventLike,
  deps: HookDispatchDeps,
  manifest: OwnedRoute[],
): Promise<Response> {
  const steamProfile =
    deps.steamLinkingEnabled &&
    decideRoute(event.request, [{ ...PROFILE_READ, enabled: true }], event.url);
  const route = steamProfile || decideRoute(event.request, manifest, event.url);
  if (
    event.route?.id === ADMIN_EVENT_EDIT_REDIRECT_ID ||
    event.route?.id === ADMIN_EVENT_CREATE_REDIRECT ||
    route?.path === ADMIN_EVENT_CREATE_REDIRECT
  ) {
    return deps.honoFetch(event.request);
  }
  if (route && !eventMarkdownShadowsPage(event, route))
    return dispatchKitRequest(event, deps, route);
  const selection = familyRouteFor(event, manifest, deps.apiFamilies);
  if (!selection) {
    return (await dispatchLegacySuffixRead(event, deps, manifest)) ?? deps.honoFetch(event.request);
  }
  const { route: apiRoute, family } = selection;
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
      return deps.honoFetch(event.request);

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
  if (route === KIT_HOTZONE_SIGNAL_ROUTE) {
    const context = new Context<{ Bindings: Env }>(event.request);
    const season = context.req.query("season") ?? null;
    const refused = await refuseHotzone(context, parseSeasonParam(season) ? 404 : 400, requestId);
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
  // Native archive and list reads share the Hono guard and anonymous cache.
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
          return renderMemberRead(event, reads, deps);
        },
        requestId,
      );
    } else {
      const [, homePanels] = await Promise.all([
        bridgeSession(),
        route.path === "/" ? deps.homePanelsFor?.(event.request) : undefined,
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
  } else if (isContentLeafPath(route.path)) {
    response = await deps.resolve(event, {
      transformPageChunk: ({ html }) => transformContentLeafChunk(html),
    });
  } else {
    response = await deps.resolve(event);
  }
  if (event.route?.id === HONO_FALLBACK_ROUTE_ID) return response;
  const locals = event.locals as Partial<KitLocals> | undefined;
  const renewHome =
    route.path === "/" &&
    response === releasedMemberResponse &&
    event.request.method === "GET" &&
    !event.isDataRequest &&
    response.status === 200 &&
    response.headers.get("content-type")?.includes("text/html") &&
    locals?.status === "authenticated";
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
        locals.session?.member === true &&
        ["/leaderboards/members", "/profile", "/members/:user"].includes(route.path))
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
    const adminDocument = /^\/admin(?:\/|$)/.test(event.url.pathname) && locals.session?.moderator;
    try {
      const cookie =
        accountDocument || adminDocument
          ? await deps.authStatusCookieFor(event, accountDocument)
          : null;
      if (cookie) {
        const headers = new Headers(response.headers);
        headers.append("set-cookie", cookie);
        response = new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }
    } catch (err) {
      console.warn("kit auth-status probe unavailable; rendering without probe cookie.", {
        exception: (err as Error)?.constructor?.name ?? "unknown",
      });
    }
  }
  const documentRotationFor = renewHome
    ? deps.homeRenewalFor
    : releasedEventDetailRenewsSession(route, event, response)
      ? deps.eventDetailRotationFor
      : undefined;
  if (documentRotationFor) {
    try {
      const cookie = await documentRotationFor(event);
      if (cookie) {
        const headers = new Headers(response.headers);
        headers.append("set-cookie", cookie);
        response = new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }
    } catch (err) {
      console.warn("kit document rotation unavailable; rendering without renewal.", {
        exception: (err as Error)?.constructor?.name ?? "unknown",
      });
    }
  }
  if (deps.adminRenewalFor && releasedAdminRenewsSession(route, event, response)) {
    try {
      const cookie = await deps.adminRenewalFor(event);
      if (cookie) {
        const headers = new Headers(response.headers);
        headers.append("set-cookie", cookie);
        response = new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }
    } catch (err) {
      console.warn("kit admin renewal unavailable; rendering without renewal.", {
        exception: (err as Error)?.constructor?.name ?? "unknown",
      });
    }
  }
  if (releasedProfileConsumesJoinFlash(route, event, response)) {
    const c = new Context(event.request);
    c.res = response;
    deleteCookie(c, JOIN_RESULT_COOKIE, deleteOpts);
    response = c.res;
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
      const c = new Context(event.request);
      c.res = response;
      deleteCookie(c, EXPIRED_WRITE_COOKIE, deleteOpts);
      response = c.res;
      response.headers.set("cache-control", "private, no-store");
      response.headers.delete("etag");
    }
  }
  return finishKitResponse(response, event, deps, requestId);
}

interface KitApiFamily {
  flag: string | undefined;
  routes: readonly KitApiRoute[];
  origin?: string;
  crossOriginRefusal?: (request: Request, requestId: string) => Response | Promise<Response>;
  legacySuffix?: {
    path: string;
    keyFor: (request: Request, raw: string, decoded: string | null) => string | undefined;
    read: (request: Request, key: string, requestId: string) => Promise<Response | null>;
  };
}

interface KitApiRoute extends OwnedRoute {
  reads: RouteReads;
  dynamic?: {
    id: string;
    matches: (raw: string, decoded: string) => boolean;
    releaseReservedLiteral?: true;
  };
}

export function kitPublicToolsFamily(appUrl: string, staticFlag: string | undefined): KitApiFamily {
  const production = appUrl === PRODUCTION_APP_URL || ISOLATED_CUTOVER_ORIGIN.test(appUrl);
  return {
    flag: production ? staticFlag : "true",
    routes: [CROSSPLAY_PATH, PLANNER_PATH].map((path) => ({
      method: "GET",
      path,
      enabled: true,
      reads: "public",
    })),
  };
}

export function kitGamePickerFamily(appUrl: string, emberFlag: string | undefined): KitApiFamily {
  const production = appUrl === PRODUCTION_APP_URL || ISOLATED_CUTOVER_ORIGIN.test(appUrl);
  return {
    flag: production ? emberFlag : "true",
    origin: appUrl,
    routes: [{ method: "GET", path: "/tools/game-picker", enabled: true, reads: "public" }],
  };
}

export function kitCoreOpsFamily(
  appUrl: string,
  emberFlag: string | undefined,
  opsFlag: string | undefined,
): KitApiFamily {
  let flag: string | undefined;
  if (appUrl === PRODUCTION_APP_URL || ISOLATED_CUTOVER_ORIGIN.test(appUrl)) {
    flag = emberFlag;
  } else if (appUrl === STAGING_APP_URL) {
    flag = opsFlag ?? "true";
  } else if (opsFlag === "true") {
    const app = URL.parse(appUrl);
    if (app?.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(app.hostname))
      flag = opsFlag;
  }
  return {
    flag,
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
  // suffix registration still has to match Hono's original request path.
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

function familyRouteFor(
  event: HookEventLike,
  manifest: OwnedRoute[],
  families: readonly KitApiFamily[] | undefined,
): { route: KitApiRoute; family: KitApiFamily } | undefined {
  const id = event.route?.id;
  if (!id || event.isDataRequest || !families?.some(({ flag }) => flag === "true"))
    return undefined;
  // Kit may strip the data suffix from event.url. Match the original request.
  const { origin, pathname } = new URL(event.request.url);
  const decoded = normalizePath(pathname, false);
  if (!decoded || decoded.endsWith(DATA_SUFFIX) || isInNamespace(decoded, KIT_ASSET_ROOT))
    return undefined;

  const method = event.request.method === "HEAD" ? "GET" : event.request.method;
  let selected: { route: KitApiRoute; family: KitApiFamily } | undefined;
  for (const family of families) {
    if (family.flag !== "true") continue;
    if (
      family.origin !== undefined &&
      (origin !== family.origin || event.url.origin !== origin || event.url.pathname !== pathname)
    ) {
      continue;
    }
    for (const route of family.routes) {
      if (route.method !== method && !(route.dynamic && route.method === "*")) continue;
      if (route.dynamic) {
        if (
          id !== route.dynamic.id ||
          (isReservedPath(decoded) &&
            (!route.dynamic.releaseReservedLiteral ||
              pathname !== decoded ||
              pathname.includes("%") ||
              !matchPattern(route.path, pathname))) ||
          !route.dynamic.matches(pathname, decoded)
        )
          continue;
      } else if (
        id !== pathname ||
        route.path !== pathname ||
        decoded !== pathname ||
        pathname.includes("[") ||
        pathname.includes(":") ||
        pathname.includes("%")
      )
        continue;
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
  if (route.dynamic) return route.enabled && !route.documentGetOnly ? selected : undefined;
  return enabledRouteFor({ method: event.request.method, path: pathname }, [route], {
    originalUrl: event.request.url,
    reservedReleases: [route],
  })
    ? selected
    : undefined;
}
