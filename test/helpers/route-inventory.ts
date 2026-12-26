import { KIT_AFFILIATE_PROGRAM_ROUTES } from "../../src/admin/kit-affiliate-programs";
import { KIT_ADMIN_FEATURED_LEGACY_ROUTES } from "../../src/admin/kit-featured-legacy-routes";
import {
  adminWritePath,
  KIT_ADMIN_OPS_ROUTES,
  KIT_QUEUE_PREVIEW_ROUTE,
} from "../../src/admin/kit-serving";
import { KIT_SOURCE_EVIDENCE_ROUTES } from "../../src/admin/kit-source-evidence-route";
import { QUEUE_REDISPATCH_PATH } from "../../src/admin/queue-redispatch";
import { AGENT_EVENTS_PATH } from "../../src/agent-events/route";
import { EVENT_MARKDOWN_PATH } from "../../src/ai-friendly/kit-event-markdown-routes";
import { EVENT_CALENDAR_ROUTE } from "../../src/events/kit-event-calendar-route";
import { KIT_EVENT_WRITE_ROUTES } from "../../src/events/kit-event-write-routes";
import { KIT_EVENT_JSON_ROUTE } from "../../src/events/kit-json-routes";
import { KIT_DISCORD_SYNC_ROUTE } from "../../src/leaderboards/discord-sync";
import { KIT_HOTZONE_SIGNAL_ROUTE } from "../../src/hotzones/kit-signal-route";
import { PUBLIC_READ_PATHS } from "../../src/kit-public-fallback";
import { KIT_PROFILE_WRITE_ROUTES } from "../../src/profiles/kit-write-route";
import { PUBLIC_API_PATHS } from "../../src/public-data/kit-routes";
import {
  ROUTE_MANIFEST,
  KIT_PUBLIC_TOOLS_FAMILY,
  kitCoreOpsFamily,
} from "../../src/route-ownership";
import { KIT_AUTH_ROUTES } from "../../web/src/lib/server/auth";

export type RouteInventoryEntry = {
  method: string;
  path: string;
  auth: string;
};

type Route = Pick<RouteInventoryEntry, "method" | "path">;

const key = (route: Route) => `${route.method} ${route.path}`;

export function routeInventory(routes: readonly Route[]): RouteInventoryEntry[] {
  const registrations = new Map(routes.map((route) => [key(route), route]));
  return [...registrations.keys()].sort().map((name) => {
    const { method, path } = registrations.get(name)!;
    let auth = "public";
    if (path === "/*") auth = "middleware";
    else if (path === "/admin/ops-overrides") auth = "ops-control-bearer";
    else if (path === "/admin/queue/source-evidence/:id") auth = "evidence-bearer";
    else if (path.startsWith("/admin/queue/") && registrations.has("ALL /admin/queue/*"))
      auth = "staging-operator";
    else if ((path === "/admin" || path.startsWith("/admin/")) && registrations.has("ALL /admin/*"))
      auth = "moderator";
    else if (path === "/profile" && registrations.has("ALL /profile")) auth = "member";
    else if (path === "/leaderboards/members" && registrations.has("ALL /leaderboards/members"))
      auth = "member";
    else if (method === "GET" && path === "/members/") auth = "public";
    else if (path === "/members" && registrations.has("ALL /members/*")) auth = "member";
    else if (path.startsWith("/members/") && registrations.has("ALL /members/*")) {
      auth = method === "PATCH" || method === "POST" ? "member-owner" : "member";
    } else if (path === "/events.json" || (method === "GET" && path === "/events/:key"))
      auth = "session";
    else if (path === "/e/:key" || path === "/events/:file{.+\\.ics}")
      auth = "public-draft-moderator";
    else if (path === "/e/:file{.+\\.md}") auth = "public-draft-403";
    else if (
      (path === "/events/:key/rsvp" && (method === "PUT" || method === "DELETE")) ||
      (path === "/e/:key/rsvp" && method === "POST")
    )
      auth = "member-decoy";
    else if (
      (path === "/events" && method === "POST") ||
      (path === "/events/:key" && method === "PATCH") ||
      (method === "POST" &&
        (path === "/events/:key/publish" ||
          path === "/events/:key/cancel" ||
          path === "/events/:key/duplicate" ||
          path === "/events/:key/rsvp-pause" ||
          path === "/events/:key/rsvp-reopen"))
    )
      auth = "moderator";
    else if (path === "/api/agent-events") auth = "machine-bearer";
    else if (path === "/__probe/voice-move" || path === "/__probe/voice-move/session")
      auth = "staging-member";
    else if (path === "/auth/qa/:identity" || path === "/__probe/alert") auth = "staging-token";
    else if (path === "/auth/discord/callback" || path === "/join/callback") auth = "oauth-state";
    return { method, path, auth };
  });
}

export function assertRouteReferences(
  inventory: RouteInventoryEntry[],
  tests: Record<string, string>,
  docs: Record<string, string>,
) {
  // Patterns can contain spaces inside regexes.
  const referenced = new Set(
    Object.values(tests).flatMap((source) =>
      [
        ...source.matchAll(/^\/\/ route-inventory: ([!#$%&'*+.^_`|~0-9A-Z-]+ \/[^\r\n]*)\r?$/gm),
      ].map((match) => match[1]!),
    ),
  );
  const documented = new Set(
    Object.values(docs).flatMap((source) =>
      [...source.matchAll(/`([!#$%&'*+.^_`|~0-9A-Z-]+ \/[^`\r\n]*)`/g)].map((match) => match[1]!),
    ),
  );
  const problems: string[] = [];
  for (const route of inventory) {
    const name = key(route);
    if (!referenced.has(name)) problems.push(`Missing test reference: ${name}`);
    if (!documented.has(name)) problems.push(`Missing parity/URL entry: ${name}`);
  }
  const names = new Set(inventory.map(key));
  for (const name of referenced) {
    if (!names.has(name)) problems.push(`Stale test reference: ${name}`);
  }
  if (problems.length)
    throw new Error(
      [
        "Route inventory references:",
        ...problems.sort(),
        "Add // route-inventory: METHOD /pattern to an existing endpoint test (not the inventory guard).",
        "Add an exact `METHOD /pattern` entry to docs/parity.md or docs/url-freeze.md.",
        "If no test exists, file a follow-up; do not claim behavioral coverage from this reference check.",
      ].join("\n"),
    );
}

export function assertRouteInventory(
  actual: RouteInventoryEntry[],
  expected: RouteInventoryEntry[],
) {
  const problems: string[] = [];
  const actualByKey = new Map(actual.map((route) => [key(route), route]));
  const expectedByKey = new Map(expected.map((route) => [key(route), route]));
  if (actualByKey.size !== actual.length) problems.push("Duplicate method/path in live routes");
  if (expectedByKey.size !== expected.length)
    problems.push("Duplicate method/path in route-inventory.json");

  for (const [name, route] of actualByKey) {
    const saved = expectedByKey.get(name);
    if (!saved) problems.push(`Added route: ${name} (auth: ${route.auth})`);
    else if (saved.auth !== route.auth) {
      problems.push(`Auth changed: ${name}: ${saved.auth} -> ${route.auth}`);
    }
  }
  for (const name of expectedByKey.keys()) {
    if (!actualByKey.has(name)) problems.push(`Removed route: ${name}`);
  }

  if (problems.length) {
    throw new Error(
      [
        "Route inventory drift:",
        ...problems.sort(),
        "Update test/fixtures/route-inventory.json after checking the route and auth change.",
        "Reference each method/path in an endpoint test and docs/parity.md or docs/url-freeze.md.",
        "Run npm run check. Do not add untested routes to the inventory to silence this guard.",
      ].join("\n"),
    );
  }
}

// Keep the method and path spelling from the URL freeze. The hook enforces
// these boundaries even when Kit finds no page or endpoint for a request.
export const hookGates = [
  "/*",
  "/admin/*",
  "/admin/queue/*",
  "/leaderboards/members",
  "/members/*",
  "/profile",
];
export const retiredMembers = ["/members/"];

export function siteRoutes(): Route[] {
  const pages = [
    ...ROUTE_MANIFEST.filter(({ path }) => !path.startsWith("/hotzones/")),
    KIT_HOTZONE_SIGNAL_ROUTE,
    ...KIT_PUBLIC_TOOLS_FAMILY.routes.filter(({ path }) => path !== "/tools/game-picker"),
  ].filter(({ enabled }) => enabled);
  const adminForms = [
    ...pages.map(({ path }) => path),
    ...KIT_EVENT_WRITE_ROUTES.map(({ path }) => "/admin" + path),
    "/admin/featured/:id/delete",
    "/admin/featured/:id/unpublish",
  ].filter((path) => adminWritePath(path) === path);
  const routes: Route[] = [
    ...hookGates.map((path) => ({ method: "ALL", path })),
    ...pages,
    ...KIT_AUTH_ROUTES,
    ...KIT_AFFILIATE_PROGRAM_ROUTES,
    ...KIT_ADMIN_FEATURED_LEGACY_ROUTES,
    ...KIT_ADMIN_OPS_ROUTES,
    ...KIT_SOURCE_EVIDENCE_ROUTES,
    KIT_QUEUE_PREVIEW_ROUTE,
    { method: "POST", path: "/admin" + QUEUE_REDISPATCH_PATH },
    ...[...new Set(adminForms)].map((path) => ({ method: "POST", path })),
    ...KIT_PROFILE_WRITE_ROUTES,
    ...kitCoreOpsFamily("https://togetherweown.com").routes.filter(
      ({ method }) => method !== "GET",
    ),
    { method: "POST", path: AGENT_EVENTS_PATH },
    { method: "POST", path: "/mcp" },
    { method: "OPTIONS", path: "/mcp" },
    ...[
      ...PUBLIC_READ_PATHS,
      EVENT_MARKDOWN_PATH,
      EVENT_CALENDAR_ROUTE,
      PUBLIC_API_PATHS.event,
      ...retiredMembers,
    ].map((path) => ({ method: "GET", path })),
    KIT_EVENT_JSON_ROUTE,
    KIT_DISCORD_SYNC_ROUTE,
    ...KIT_EVENT_WRITE_ROUTES.flatMap(({ method, path }) =>
      (method === "*" ? ["PUT", "DELETE", "ALL"] : [method]).map((method) => ({ method, path })),
    ),
  ];
  // Kit tries literals before dynamic segments, and suffixed parameters
  // before the plain event key. The accessibility audit uses this order.
  const rank = ({ path }: Route) => (!path.includes(":") ? 0 : path.includes("{") ? 1 : 2);
  return routes.map(({ method, path }) => ({ method, path })).sort((a, b) => rank(a) - rank(b));
}

export function siteRouteInventory() {
  return routeInventory(siteRoutes());
}
