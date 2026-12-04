import {
  catalogNamespace,
  catalogNotFound,
  DEALS_MARKDOWN_PATH,
  gameDetailOrShareSlugFromPath,
  gameMarkdownSlugFromPath,
} from "./games/routes";
// Exact route ownership for the SvelteKit strangler.
//
// One method-aware, server-controlled decision per request, made in the Kit
// hook before Kit resolve and before any auth/body read: a Hono-owned request
// never reaches resolve(), a Kit-owned request never reaches the Hono app.
// Hono is the default for every path; a native route renders in Kit only when
// its manifest entry is explicitly enabled, so disabling a route rolls back to
// the unchanged in-process Hono handler with no replay and no self-HTTP.
//
// The decision reads the method and path only. Query strings, headers,
// cookies and bodies are never inputs: renderer-override hints smuggled in any
// of those are ignored, and the original Request passes through untouched
// (query preserved, body unread) to whichever renderer owns it.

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

export type RouteOwner = "kit" | "hono";

// "public" routes render outside the member-read boundary and must not query
// member owners. Anything else (including an absent field) is member data.
export type RouteReads = "public" | MemberRead;

export interface OwnedRoute {
  // Uppercase HTTP method, for example "GET". Never list HEAD: it follows the
  // matching GET entry, while every other method stays distinct.
  method: string;
  // Exact path ("/events/past") or :param pattern ("/events/:key").
  path: string;
  // Native rendering stays off until explicitly enabled.
  enabled: boolean;
  reads?: RouteReads;
  // An exact-origin staging document opt-in; no implicit HEAD or Kit data route.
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

// The archive page, events list, hot-zone heatmaps, member board and the
// about/faq, join and recovery leaves render natively. Privacy and rules are
// staging-only opt-ins; profile and the remaining admin routes stay on Hono.
// Returning an entry to `enabled: false` restores Hono ownership for rollback.
// Production (the Hono Worker) sees no traffic change for a
// disabled path; the preview Worker moves a Kit-owned path back to Hono by
// design — that is the rollback. Add one entry per migrated route, enabled
// only when its Kit handler is ready to own the exact method/path. Only GET
// is listed per page (HEAD follows its GET entry). The auth family controls
// the two Join OAuth endpoints independently of the document through the
// default-off KIT_ROUTE_AUTH flag.
// Exported so the preview parity script derives its expected renderer from the
// shipped manifest instead of hard-coding "kit": flipping enabled flips the
// gate for the right reason.
export const ROUTE_MANIFEST: OwnedRoute[] = [
  // GET also owns HEAD; disable this entry to restore Hono until retirement.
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
  // Moderator dashboard: member data, so the Kit branch renders
  // inside the member-read boundary with this declaration and the bridged
  // viewer. Off until the enablement review: the Hono panel answers meanwhile.
  {
    method: "GET",
    path: "/admin",
    enabled: false,
    reads: { resource: "dashboard", action: "view", route: "admin.dashboard" },
  },
  // Moderator featured list: member data, so the Kit branch renders
  // inside the member-read boundary with this declaration and the bridged
  // viewer. Off until the enablement review: the Hono panel answers meanwhile.
  // The new/edit POST siblings have their own ownership contract.
  {
    method: "GET",
    path: "/admin/featured",
    enabled: false,
    reads: { resource: "featured_contents", action: "list", route: "admin.featured.index" },
  },
  // Moderator featured create form: member data, so the Kit branch renders
  // inside the member-read boundary with this declaration and the bridged
  // viewer. Same declaration as the Hono handler (admin.featured.create,
  // src/admin/routes.tsx). The create POST follows the Admin form ownership
  // gate below and invokes the shared create controller.
  {
    method: "GET",
    path: "/admin/featured/new",
    enabled: false,
    reads: { resource: "featured_contents", action: "view", route: "admin.featured.create" },
  },
  // Moderator featured edit form: member data, so the Kit branch renders
  // inside the member-read boundary with this declaration and the bridged
  // viewer. Same declaration as the Hono handler (admin.featured.edit,
  // src/admin/routes.tsx). The edit, delete and unpublish POSTs follow the
  // Admin form ownership gate and invoke shared controllers.
  {
    method: "GET",
    path: "/admin/featured/:id",
    enabled: false,
    reads: { resource: "featured_contents", action: "view", route: "admin.featured.edit" },
  },
  // Read-only activity-log viewer: the same bounded subject/causer filters and
  // newest-first paging as the Hono panel, audited by the member-read boundary
  // with this declaration and the bridged viewer. Off until the enablement
  // review: the Hono viewer answers meanwhile.
  {
    method: "GET",
    path: "/admin/activity-log",
    enabled: false,
    reads: { resource: "activity_log", action: "list", route: "admin.activity-log.index" },
  },
  // Moderator events list: same declaration as the Hono handler
  // (admin.events.index, src/admin/routes.tsx). The Admin dispatcher enables
  // this GET and selects the shared event create controller for the POST.
  {
    method: "GET",
    path: "/admin/events",
    enabled: false,
    reads: { resource: "events", action: "list", route: "admin.events.index" },
  },
  // Moderator event-create form: same declaration as the Hono handler
  // (admin.events.create, src/admin/routes.tsx). The Admin dispatcher enables
  // this GET. The form submits to POST /admin/events.
  {
    method: "GET",
    path: "/admin/events/new",
    enabled: false,
    reads: { resource: "events", action: "view", route: "admin.events.create" },
  },
  // Only the admin dispatcher can serve this redirect. The exact entry wins
  // over the edit form's :key pattern even while disabled.
  {
    method: "GET",
    path: "/admin/events/create",
    enabled: false,
    reads: { resource: "events", action: "view", route: "admin.events.legacy-create" },
  },
  // Moderator event-edit form: same declaration as the Hono handler
  // (admin.events.edit, src/admin/routes.tsx). The Admin dispatcher also
  // admits eligible POSTs before dispatch to their shared write controllers.
  {
    method: "GET",
    path: "/admin/events/:key",
    enabled: false,
    reads: { resource: "events", action: "view", route: "admin.events.edit" },
  },
  // Legacy bookmark: only the guarded admin dispatcher may release the redirect.
  {
    method: "GET",
    path: "/admin/events/:key/edit",
    enabled: false,
    reads: { resource: "events", action: "view", route: "admin.events.legacy-edit" },
  },
  // Join-attempts audit list: member data, so the Kit branch renders
  // inside the member-read boundary with this declaration and the bridged
  // viewer. Enabled after the enablement review; returning this entry to
  // enabled: false restores Hono ownership as the rollback.
  // Row detail links target the Kit /admin/join-attempts/:id page below.
  {
    method: "GET",
    path: "/admin/join-attempts",
    enabled: true,
    reads: { resource: "join_attempts", action: "list", route: "admin.join-attempts.index" },
  },
  // Join-attempt detail: member data, so the Kit branch renders inside the
  // member-read boundary with this declaration and the bridged viewer. Same
  // declaration as the Hono handler (admin.join-attempts.show,
  // src/admin/routes.tsx): the canonical-ID admission, the shared
  // getJoinAttempt retention-window lookup, and the outcome/source/time/trace
  // fields with safe back navigation. Enabled after the enablement review;
  // returning this entry to enabled: false restores Hono ownership as the
  // rollback.
  {
    method: "GET",
    path: "/admin/join-attempts/:id",
    enabled: true,
    reads: { resource: "join_attempts", action: "view", route: "admin.join-attempts.show" },
  },
  { method: "GET", path: "/auth/recover", enabled: true, reads: "public" },
  // Profile reads default to Hono. Steam linking selects Kit for GET and HEAD
  // /profile on the configured origin. Other member reads and the retired
  // directory's terminal 404s follow their own route rules.
  PROFILE_READ,
  {
    method: "GET",
    path: "/members/:user",
    enabled: false,
    reads: { resource: "profile", action: "view", route: "profiles.show" },
  },
  // Hot-zone heatmaps: public aggregates with the same reads and cache policy
  // as the Hono handlers (src/hotzones/routes.tsx). Keep concrete signals
  // separate from the default-off generic refusal family.
  { method: "GET", path: "/hotzones", enabled: true, reads: "public" },
  { method: "GET", path: "/hotzones/joins", enabled: true, reads: "public" },
  { method: "GET", path: "/hotzones/voice", enabled: true, reads: "public" },
  { method: "GET", path: "/hotzones/games", enabled: true, reads: "public" },
  // Member leaderboard: member data, so the Kit branch renders inside the
  // member-read boundary with this declaration and the bridged viewer. Same
  // gate order, grammar and reads as src/leaderboards/routes.tsx. Enabled
  // after the executed member-board parity journey earned the fresh
  // privacy verdict; returning this entry to enabled: false restores Hono
  // ownership as the rollback.
  {
    method: "GET",
    path: "/leaderboards/members",
    enabled: true,
    reads: { resource: "leaderboard", action: "list", route: "leaderboards.members" },
  },
  // Live event detail: the Kit read model (src/events/kit-detail.ts) mirrors
  // the served GET /e/:key handler — role checks, member-only attendee
  // disclosure, related/neighbor content and safe Event JSON-LD — audited by
  // the member-read boundary with this declaration and the bridged viewer.
  // Off until the RSVP companion passes: Hono answers meanwhile, and JSON/ICS
  // stay Hono-owned with no entries of their own.
  {
    method: "GET",
    path: "/e/:key",
    enabled: false,
    reads: { resource: "member", action: "list", route: "events.page" },
  },
];

const ATTENDANCE_FIXTURE_PATH = "/admin/attendance";

// Fixture-only manifest for executed parity journeys. The generated loopback
// worker can enable specific routes for their Kit journeys and captures.
// Flags are honoured only for an HTTP loopback APP_URL;
// deployed Workers retain the shipped manifest. No flag mutates that manifest.
// The fixture exercises the actual Kit dispatcher rather than a second render
// implementation. Each override is restricted to its exact method and path;
// absent flags leave the manifest unchanged, including the disabled join route.
// An invalid or non-loopback APP_URL also leaves production ownership unchanged.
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
  // These Kit-only evidence routes have no Hono twin.
  // Build them from fixture data, separate from the shipped manifest literals.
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
      // The service audits the submit; the detail boundary keeps its response private.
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

// Staging Kit starts with every route on Hono. The staging hostname or any
// rollout flag selects this restrictive manifest, even with a misconfigured
// APP_URL. Only the exact staging APP_URL can enable a family; absent or
// malformed flags keep it off. Staging-only approvals do not change the
// shared manifest used outside the rollout.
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
    // With rollout flags present an invalid URL must not select the preview manifest.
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
  // Static pages are the second cumulative rollout stage; they cannot precede
  // the archive family even if a Worker variable is set out of band.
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

// The production apex and the isolated cutover Worker never fall through to
// the preview manifest. Canonical document and Ember calendar GETs can opt in here.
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

// Response header set only on the Kit-rendered branch of the hook, so the
// preview parity check and worker e2e can prove which renderer answered.
// Hono responses (honoFetch or the catch-all fallback) never carry it.
export const KIT_RENDERER_HEADER = "x-two-renderer";
export const KIT_RENDERER_VALUE = "kit";

// Hono owns the API namespace and operational endpoints by default.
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

// Exact static entries beat :param patterns; among patterns the one with more
// static segments wins; manifest order breaks remaining ties.
function bestMatch(path: string, manifest: OwnedRoute[]): OwnedRoute | undefined {
  let best: OwnedRoute | undefined;
  let bestStatic = -1;
  // Exact matches use the maximum score below.
  // Pattern scores count path segments, so they cannot equal it.
  // This puts an exact match above every matching pattern,
  // regardless of manifest order. The strict comparison keeps
  // the first entry when two scores tie, including exact ties.
  // A disabled winner still prevents a lower-scored route
  // from taking ownership: enabledRouteFor checks it only
  // after this selection completes.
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
  // The reservation applies after decoding, but its release applies only to
  // the concrete pathname. Encoded aliases and Kit data suffixes stay on Hono.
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

// A future family can supply concrete releases with its enabled manifest.
// List uppercase methods and literal pathnames. GET includes HEAD as usual.
export function resolveRouteOwner(
  decision: RouteDecision,
  manifest: OwnedRoute[] = ROUTE_MANIFEST,
  reservedReleases?: readonly RouteDecision[],
): RouteOwner {
  return enabledRouteFor(decision, manifest, { reservedReleases }) ? "kit" : "hono";
}

// Hook entry point: checks the method and URL, leaving the body unread and
// the original URL (query included) intact for the owner.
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

// Kit-side reads: only an authenticated bridge decision names a viewer.
function viewerOf(locals: unknown): string | null {
  const bridged = locals as Partial<KitLocals> | undefined;
  return bridged?.status === "authenticated" ? (bridged.session?.userId ?? null) : null;
}

// The validated id dispatchHookRequest merged into locals on the Kit branch.
// Read back defensively: only the string the dispatch set can reach an
// error.alert line (alertRequestError re-validates at emit).
function kitRequestId(locals: unknown): string | undefined {
  const id = (locals as { requestId?: unknown } | undefined)?.requestId;
  return typeof id === "string" ? id : undefined;
}

// The Kit catch-all route id that hands the request to the Hono app. Shared
// here so the hook and its tests agree without importing SvelteKit code.
export const HONO_FALLBACK_ROUTE_ID = "/[...path]";

// Minimal structural shape of the SvelteKit hook event the dispatch needs.
// Deliberately framework-free: the root Vitest suite cannot transform
// web/src/hooks.server.ts (web/tsconfig.json extends the SvelteKit-generated
// $app/tsconfig, so the vite:oxc transform fails under coverage), hence this
// helper lives here and the hook test targets it directly.
export interface HookEventLike {
  request: Request;
  url: URL;
  route: { id?: string | null } | null | undefined;
  // Kit locals the session bridge merges on the Kit branch only. Hono-owned
  // requests never touch this: their session stays Hono's own read. Typed
  // unknown because the core cannot import Kit's App.Locals (web-only,
  // generated) and an index-signature bag would reject that interface; the
  // merge below narrows through one documented cast.
  locals?: unknown;
  isDataRequest?: boolean;
}

// SvelteKit resolve options the core forwards for content leaves only.
// Structural on purpose (no Kit import): transformPageChunk receives the
// rendered HTML and returns its replacement. Every other route resolves
// without options, exactly as before, so existing resolve stubs stay valid.
export interface KitResolveOptions {
  transformPageChunk?: (input: { html: string }) => string;
}

declare const __TWO_WEB_1033_COMPAT__: boolean;

export interface HookDispatchDeps {
  catalog?: { games?: string; deals?: string; index?: string };
  appUrl: string;
  admin?: { env: Env; completeForm: () => never }; // Must share the preview endpoint's Worker env.
  // Signature-only notice peek, independent of the public route's session store.
  sessionSecret?: string;
  // Archive and static opt-ins are shared by the separate staging and
  // production selectors. Events, home and join are staging-only.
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
  // Optional manifest override for tests. Production wiring never passes
  // one: the hook forwards only the loopback parity-fixture flag below and
  // the core alone turns flag + appUrl into the fixture route choice.
  manifest?: OwnedRoute[];
  // Loopback Kit parity fixture flags, forwarded from env as booleans.
  // fixtureManifestFor requires an HTTP loopback appUrl; deployed Workers
  // cannot enable routes through these flags or mutate ROUTE_MANIFEST.
  fixtureMemberBoard?: boolean;
  // Live event-detail fixture flag for the RSVP companion's executed journey:
  // same loopback-only honouring as the board flag above. The shipped detail
  // entry stays disabled; the fixture worker alone enables it.
  fixtureEventDetail?: boolean;
  // Join remains Hono-owned outside the loopback parity fixture.
  fixtureJoin?: boolean;
  // Recovery checks its own admission before passing display data to the page.
  recoveryPage?: (request: Request, render: RecoveryRender, requestId: string) => Promise<Response>;
  fixtureAdminDashboard?: boolean;
  fixtureAdminAttendance?: boolean;
  steamLinkingEnabled?: boolean;
  // Optional read-only session bridge. Runs only after a Kit
  // ownership decision and merges its decision into event.locals before
  // resolve, so Kit loads share one session decision. Absent by default:
  // without it the dispatch behaves exactly as before.
  sessionFor?: (event: HookEventLike) => Promise<KitLocals>;
  // Fixed, viewer-invariant home panels. No session or resolve callback.
  homePanelsFor?: (request: Request) => Promise<KitHomePanels>;
  homeRenewalFor?: (event: HookEventLike) => Promise<string | null>;
  // The account-document proof is supplied only after audit release and full-HTML
  // classification below; callers without it retain the moderator admin scope.
  authStatusCookieFor?: (
    event: HookEventLike,
    releasedAccountDocument?: boolean,
  ) => Promise<string | null>;
  // Optional sliding-session renewal for the native Kit event detail. Runs
  // only after the member-read boundary releases a successful GET (see
  // releasedEventDetailRenewsSession): a refused, failed, throttled or
  // redirected read never reaches it, so the bearer stays live for the
  // retry. Absent by default: without it the dispatch behaves exactly as
  // before.
  eventDetailRotationFor?: (event: HookEventLike) => Promise<string | null>;
  // Optional sliding-session renewal for Kit-served admin reads. Runs
  // only after the member-read boundary releases an eligible GET document or
  // legacy bookmark redirect (see releasedAdminRenewsSession).
  adminRenewalFor?: (event: HookEventLike) => Promise<string | null>;
  // Access-log sink for member-read Kit routes. Absent or null refuses the read.
  accessSink?: () => Promise<AccessSink | null>;
  // Post-release hook for member-read routes: runs only after the boundary
  // released the buffered response, outside its capture (see
  // memberReadResponse). The member board uses it to write its anonymous
  // board-view log, which is not a member read and must neither run inside
  // the capture nor be refused by it. Absent by default.
  afterMemberRead?: (event: HookEventLike, response: Response) => Promise<void>;
  // Native archive guard/cache around Kit SSR. The hook binds env into this
  // (request, render, requestId) => dispatchPastArchiveRequest(...); the core
  // decides WHEN it runs, so the route-id branch is pinned here instead
  // of in web/src/hooks.server.ts. Absent by default: without it the dispatch
  // behaves exactly as before.
  pastArchive?: (
    request: Request,
    render: () => Promise<Response>,
    requestId?: string,
  ) => Promise<Response>;
  // Native events-list guard/cache around the Kit endpoint render. Same binding shape as the
  // archive; the list entry ships disabled, so production never reaches this
  // branch until the companion card enables it.
  eventsPage?: (
    request: Request,
    render: () => Promise<Response>,
    requestId?: string,
  ) => Promise<Response>;
  // Native event-detail throttle around the Kit member-read render. Same
  // binding shape as the archive/list wrappers: the hook binds env into this
  // (request, render, requestId) => dispatchEventDetailRequest(...); the core
  // decides WHEN it runs, so the route-id branch is pinned here instead
  // of in web/src/hooks.server.ts. Absent by default: without it the dispatch
  // behaves exactly as before.
  eventDetail?: (
    request: Request,
    render: () => Promise<Response>,
    requestId?: string,
  ) => Promise<Response>;
  // Native hot-zone read budget around Kit SSR. Same binding shape as the
  // archive/list wrappers: the hook binds env into this
  // (request, render, requestId) => dispatchHotzonesRequest(...); the core
  // decides WHEN it runs, so the route-id branch is pinned here instead
  // of in web/src/hooks.server.ts. Absent by default: without it the dispatch
  // behaves exactly as before.
  hotzones?: (
    request: Request,
    render: () => Promise<Response>,
    requestId?: string,
  ) => Promise<Response>;
  apiFamilies?: readonly KitApiFamily[];
  versionMetadata?: { tag?: unknown };
}

// Production Kit decoration, owned by the core so the tested path is the
// production path: the renderer marker (proves Kit answered), the Hono-parity
// security headers, the text/html charset fix and the staging X-Robots-Tag.
// web/src/hooks.server.ts is a pure env binding that supplies appUrl and
// featuredImageHosts; no test needs to import SvelteKit code to pin this.
// Wire encoding (TWO-7591): the staged edge marks fixed-length HTML
// untransformable (`cache-control: no-transform` plus Content-Length), so
// decorated Kit pages left uncompressed while other types were encoded.
// The returned body streams at unknown length so the platform's own br/gzip
// negotiation applies; Hono answers already stream inside app.fetch (the
// identical middleware in src/index.tsx) and the undecorated Hono-fallback
// path never reaches this function.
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

// Catastrophic-fallback CSP widening, async twin of the leaf allowlist: the
// fallback can be served for ANY path, so unlike the leaf pages it cannot be
// scoped by path in securityHeadersFor. After decoration, an HTML error
// response carrying the exact fallback style element gets the block's hash
// appended to style-src. Gated on status + content-type so normal pages
// never pay for a body read; the clone keeps the served body intact. The
// same-origin refusal is JSON-only and the Hono-fallback route returns
// undecorated (no CSP to widen), so this call lives only on the decorated
// dispatch path below — any new HTML decorate site must call it too.
async function allowlistKitFallbackStyle(response: Response): Promise<void> {
  if (response.status < 400) return;
  if (!(response.headers.get("content-type") ?? "").includes("text/html")) return;
  const csp = response.headers.get("Content-Security-Policy");
  if (!csp || !csp.includes("style-src 'self'")) return;
  let body: string;
  try {
    body = await response.clone().text();
  } catch (err) {
    // Fail closed to the unwidened policy: an unstyled fallback still
    // recovers through its plain anchors, while a thrown read would 500
    // the error page itself.
    console.warn("kit fallback style probe unreadable; serving without the style hash.", {
      exception: (err as Error)?.constructor?.name ?? "unknown",
    });
    return;
  }
  if (!isKitFallbackDocument(body)) return;
  response.headers.set("Content-Security-Policy", withKitFallbackStyleCsp(csp));
}

// Same-origin parity for the Kit branch (src/same-origin.ts twin, framework-free).
// Exact method + path exemptions only, never prefixes: agent ingress, the CSP
// sink and the MCP endpoint authenticate/validate independently. Mirrors the
// Hono middleware byte-for-byte: unsafe methods only, explicit Origin wins
// (including "null"/malformed), Sec-Fetch-Site same-origin is a fallback only
// when Origin is absent and only when the request origin is APP_URL, invalid
// config fails closed. Reads headers + URL only, never the body.
export function isSameOriginAllowed(request: Request, appUrl: string, url?: URL): boolean {
  const method = request.method.toUpperCase();
  let path: string;
  try {
    path = decodeRoutePath(new URL(request.url).pathname);
  } catch {
    return false;
  }
  if (!UNSAFE_METHODS.some((m) => m === method)) return true;
  // A normalized data URL must not grant an exemption absent from the actual
  // request, or vice versa. The request origin remains authoritative below.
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
  } catch {
    /* Invalid configuration fails closed, never trusts the request host. */
  }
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

// Kit 403 twin of Hono's sameOrigin refusal: identical JSON envelope +
// no-store private, plus the Kit marker and full security headers (Hono's
// refusal leaves hardened because secureHeaders runs outer; Kit must too).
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

// A member-read route renders inside the boundary. The manifest supplies the
// audit label, the bridge supplies the viewer, and a route with no declared
// read class has no declaration, so the boundary refuses it.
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

// Profile destinations are the Kit twin of Hono's post-boundary takeJoinResult
// (src/profiles/routes-gate.ts): expire the one-shot join flash only after the
// member-read boundary has released a successful HTML GET. The peek in
// readReturnJourney stays read-only, so a refused, failed, HEAD, or non-HTML
// response leaves the pending cookie untouched. Hono's deleteCookie supplies
// the zero max-age expiry with return-journey deleteOpts (path /, Secure,
// HttpOnly, SameSite Lax). No secret, new lifetime, or new cookie.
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

// Sliding renewal for the native Kit event detail: the post-release twin of
// Hono's readSession rotation (src/index.tsx re-stamps the 120-minute window
// on every authenticated page view). Only a released successful HTML GET with
// an authenticated bridge decision renews: the 200 page and the draft 403
// (Hono reads the session before the draft check, so it rotates there too).
// Redirects, 404s, the viewer-independent 410, throttles and outages return
// in Hono before any session read, so they never renew here either. The
// attendees-live fragment is excluded like Hono's non-rotating fragment read
// (src/events/routes-detail.tsx): a rotating fragment racing the reload would
// leave exactly one winner and render the loser as a guest. Not in the
// loader: that would rotate before the audit can refuse, stranding the
// session when the refusal throws the rendered response away.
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

// Rotating renewal for Kit-served admin reads: the post-release twin of Hono's
// admin-guard re-stamp (src/admin/guard.ts mints a fresh bearer with a fresh
// 120-minute window on a current bearer only). Only a released
// successful-or-missing HTML GET document or an authorized legacy event create or edit 301
// renews for an authenticated moderator. Awaiting the read boundary before
// rotating keeps the bearer live on a read refusal.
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

// Framework-free core of web/src/hooks.server.ts handle(): exactly one
// renderer runs, decided before resolve and before any auth/body read. A
// resolve() failure propagates and is never replayed through Hono. The
// catch-all fallback returns undecorated: it is Hono answering through Kit,
// so it must never carry the Kit marker or Kit security headers.
//
// The trust check and the owner decision are imported, not injected: the hook
// passes only env, honoFetch and resolve (plus an optional test manifest), so
// production wiring has no swappable decideOwner seam to mutate to always-Kit.
// The original Request passes through untouched (identity, body unread).
export async function dispatchHookRequest(
  event: HookEventLike,
  deps: HookDispatchDeps,
): Promise<Response> {
  let response = await dispatchOwnedRequest(event, deps);
  // Keep opted-in responses out of HTTP caches so a rollback reaches the
  // Worker. The renderer-scoped in-memory archive cache is unaffected.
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
            ? catalog.index === "true" && method === "GET"
            : (gameDetailOrShareSlugFromPath(path) ?? gameMarkdownSlugFromPath(path)));
    const requestId = requestReference(event.request);
    if (!enabled || event.isDataRequest || (method !== "GET" && method !== "HEAD")) {
      return finishKitResponse(catalogNotFound(event.request), event, deps, requestId);
    }
    event.locals = { ...(event.locals as object), requestId };
    const response = await finishKitResponse(await deps.resolve(event), event, deps, requestId);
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
    // Read the original literal path before Kit can normalize it or run loads.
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
        // The fixture has only a document representation. Keep data requests,
        // other methods and aliases on the default Hono path.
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

// The admin family opts into audited GET pages and guarded bookmarks.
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
  // The static endpoint shadows [key] in Kit's route IDs. POST to the
  // bookmark still selects the existing parameterized form controller.
  const formPath =
    request.method === "POST"
      ? adminFormPath(url.pathname, legacyCreate ? "/admin/events/[key]" : routeId)
      : undefined;
  const page = decideRoute(request, KIT_ADMIN_READS, url);
  const read = page && routeId === page.path.replace(/:(\w+)/g, "[$1]") ? page : undefined;
  const route = queuePreview?.path ?? endpoint?.route.path ?? formPath ?? read?.path;
  // Keep fixture-only reconciliation in its manifest and pass the other
  // unowned routes to their existing Hono guards.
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
    // Both native and direct POSTs use the dedicated Kit endpoints.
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
  // Use the tested Request-to-decision path for both the method and URL.
  const steamProfile =
    deps.steamLinkingEnabled &&
    decideRoute(event.request, [{ ...PROFILE_READ, enabled: true }], event.url);
  const route = steamProfile || decideRoute(event.request, manifest, event.url);
  // The layoutless endpoints can only resolve through moderator admission.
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
  // Kit request correlation (Hono requestLog parity): admit the validated
  // edge id (cf-ray) or mint a ULID, ignoring any client-sent x-request-id.
  // Merged into locals before resolve so Svelte loads and the error
  // boundaries read the same id the response header carries; every
  // Kit-branch return below sets it, while Hono-owned responses stay
  // untouched (their middleware sets the header in production).
  setObservedRoute(event.request, route.path);
  const requestId = assignedRequestId ?? requestReference(event.request);
  const priorLocals = (event.locals as Record<string, unknown> | undefined) ?? {};
  event.locals = { ...priorLocals, requestId };
  // Kit same-origin gate (Hono sameOrigin parity): unsafe methods need an
  // exact APP_URL Origin (or the Sec-Fetch-Site fallback when Origin is
  // absent), with only the documented machine exemptions. Refused before the
  // session bridge and before resolve, body unread, hardened like Hono.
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
    // Only the document can issue an intended cookie. Keep data URLs on the
    // legacy path and skip the session and restored-write checks on this page.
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
    // Guard refusals keep their existing Hono response bodies. The marker
    // identifies the successful Kit recovery document only.
    if (result.status !== 200 || !result.headers.get("content-type")?.includes("text/html"))
      result.headers.delete(KIT_RENDERER_HEADER);
    writeHttpRequestLog(event.request, requestId, route.path, result.status, started);
    return result;
  }
  if (route === KIT_HOTZONE_SIGNAL_ROUTE) {
    // Share Hono's season-first refusal before the API resolve or any reads.
    const context = new Context<{ Bindings: Env }>(event.request);
    const season = context.req.query("season") ?? null;
    const refused = await refuseHotzone(context, parseSeasonParam(season) ? 404 : 400, requestId);
    return finishKitResponse(refused, event, deps, requestId);
  }
  // These API handlers own route-level admission, including any conditional
  // session work. The dispatcher supplies correlation and global headers.
  if (api && route.reads === "public") {
    return finishKitResponse(await deps.resolve(event), event, deps, requestId);
  }
  // The notice has no session authority: public renders must not wait for a
  // session store just to verify it. Keep the verified bit outside mutable
  // locals too, so a load cannot invent the proof used for cookie consumption.
  const restoredWrite = await readKitRestoredWrite(
    event.request,
    deps.sessionSecret,
    event.isDataRequest,
  );
  event.locals = { ...(event.locals as Record<string, unknown>), restoredWrite };
  // Kit branch only: one read-only session decision merged into locals before
  // resolve. A bridge failure must not 500 the render — public Kit pages fail
  // closed to guest-equivalent locals, exactly as if no bridge were wired.
  // It runs outside the member-read boundary: its session read is not member data.
  // Deferred for the live detail wrapper: the bridge still precedes every
  // render, but a throttled detail client never reaches it.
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
  // Hot-zone heatmaps: the index plus the three concrete signal paths.
  const isHotzonesPage =
    event.route?.id === "/hotzones" || event.route?.id === "/hotzones/[signal]";
  // The live detail is a member read, so it renders inside the boundary; the
  // shared public-read budget runs before the session bridge through the
  // detail wrapper, exactly as the served handler throttles before any read.
  // A limited client gets its 429 without costing a Postgres session read;
  // the bridge and the member-read render run inside the wrapper for the
  // clients the budget allows through.
  const isEventDetailPage = event.route?.id === "/e/[key]";
  let response: Response;
  let releasedMemberResponse: Response | undefined;
  if (route.reads !== "public") {
    // Narrowed once for the deferred render: the closure below would lose the
    // branch narrowing on route.reads.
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
    // Content leaves keep #808's zero-stylesheet contract on the served
    // worker: the root layout's Tailwind asset is stripped after resolve and
    // <body> gains the Hono body class, so the inlined leaf block owns the
    // canvas with no render-blocking request. Gated on the manifest path
    // (not the URL), so only Kit-owned leaves take it; disabled leaves never
    // reach resolve. Every other public route resolves untouched.
    response = await deps.resolve(event, {
      transformPageChunk: ({ html }) => transformContentLeafChunk(html),
    });
  } else {
    response = await deps.resolve(event);
  }
  if (event.route?.id === HONO_FALLBACK_ROUTE_ID) return response;
  const locals = event.locals as Partial<KitLocals> | undefined;
  // Capture the audit release before the auth-status controller rewrites the body.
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
    // Match the owned manifest entry, not an arbitrary member-looking URL.
    // Only the exact buffered response released by the audit boundary qualifies.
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
    // Preserve admin fragment cookies separately; the new member scope requires
    // a full document and does not alter the existing admin controller.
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
  // Sliding renewal for the released Kit home and event detail, at the same
  // post-response position as the probe append above. A rotation that loses
  // its race resolves to no cookie (the next read retries with a live
  // bearer); a rotation store failure warns and likewise renews nothing —
  // the already-rendered member page still stands, and the old row stays
  // live because rotate is one atomic statement.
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
  // Rotating renewal for released Kit admin documents, at the same post-response
  // position as the event-detail renewal above. A rotation that loses its race
  // resolves to no cookie (nothing was minted; the next read re-decides); a rotation
  // store failure warns and likewise rotates nothing — the already-rendered
  // admin page still stands, and the old row stays live because rotation is
  // one atomic statement.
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
  // After the released response exists, and only for the two profile paths.
  // Not in the loader: that would expire the flash before the audit can refuse.
  if (releasedProfileConsumesJoinFlash(route, event, response)) {
    const c = new Context(event.request);
    c.res = response;
    deleteCookie(c, JOIN_RESULT_COOKIE, deleteOpts);
    response = c.res;
  }
  // Vary even the clean representation: a warm public page must not hide a
  // later cookie-bearing notice. Cookie-bearing documents/data are private,
  // including fetches that discard their shell and leave the notice pending.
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
    // Checking the delivered markup is essential: a route may omit its shared
    // prop, return a fragment, or render an auth/error shell after loading.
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
      // Never let a conditional cache replay a one-shot notice as a bodyless
      // response. Errors/304s above keep the cookie pending instead.
      response.headers.delete("etag");
    }
  }
  // The Hono-fallback return above stays undecorated (Hono answering
  // through Kit keeps its own header); every other Kit response carries the
  // id the boundaries render and the error.alert lines log. Guard-built
  // refusals never reach a boundary, so the wrappers above received this same
  // id and their 429 pages render it as the Hono support reference.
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
  // A dynamic family uses a mounted route ID plus an explicit path predicate.
  // Its registered path remains the trusted route label for logging.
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
      KIT_CSP_REPORTS_ROUTE,
      KIT_ALERT_PROBE_ROUTE,
      ...KIT_STAGING_VOICE_ROUTES,
    ],
  };
}

function eventMarkdownShadowsPage(event: HookEventLike, page: OwnedRoute): boolean {
  // Hono registers the suffix handler ahead of /e/:key. Preserve that
  // separation even with only the Kit HTML page enabled: declined Markdown
  // requests must fall through to Hono instead of entering the page boundary.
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
      // A mounted dynamic resource may own its method refusals as well as its writes.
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
  // A disabled page entry still reserves its pair for rollback. Check the
  // shipped entries too, since a rollout manifest can omit them entirely.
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
