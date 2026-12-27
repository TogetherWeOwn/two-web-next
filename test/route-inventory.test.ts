import { readFileSync, readdirSync } from "node:fs";
import { URL } from "node:url";
import { describe, expect, inject, it } from "vitest";
import { EVENT_MARKDOWN_PATH } from "../src/ai-friendly/kit-event-markdown-routes";
import { EVENT_CALENDAR_ROUTE } from "../src/events/kit-event-calendar-route";
import { KIT_MODERATOR_EVENT_ROUTES } from "../src/events/kit-event-write-routes";
import { env } from "./helpers/member-data";
import site from "./helpers/site-app";
import {
  assertRouteInventory,
  assertRouteReferences,
  siteRouteInventory,
  siteRoutes,
  routeInventory,
  hookGates,
  retiredMembers,
  type RouteInventoryEntry,
} from "./helpers/route-inventory";

const root = new URL("../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const inventory: RouteInventoryEntry[] = JSON.parse(read("test/fixtures/route-inventory.json"));
const tests = Object.fromEntries(
  readdirSync(new URL("test/", root), { recursive: true })
    .filter(
      (path): path is string =>
        typeof path === "string" &&
        path.endsWith(".test.ts") &&
        !["route-inventory.test.ts", "route-inventory-helper.test.ts"].includes(path),
    )
    .map((path) => [`test/${path}`, read(`test/${path}`)]),
);
const docs = Object.fromEntries(
  ["docs/parity.md", "docs/url-freeze.md"].map((path) => [path, read(path)]),
);

// The URL freeze predates these Kit-only features and loopback fixtures.
const outsideFreeze = new Set([
  "/account/games",
  "/admin/attendance",
  "/admin/game-reviews",
  "/admin/game-reviews/[id]",
  "/admin/reconciliation",
  "/admin/reconciliation/[key]",
  "/alerts/stop",
  "/auth/steam/callback",
  "/auth/steam/consent",
  "/auth/steam/login",
  "/auth/steam/sync",
  "/auth/steam/unlink",
  "/deals",
  "/deals.md",
  "/game-reviews/[slug]",
  "/game-reviews/[slug]/form",
  "/game-reviews/[slug]/reports",
  "/games",
  "/games/[slug]",
  "/games/[slug].md",
  "/games/[slug]/share.png",
  "/igdb-images/[size]/[filename]",
  "/saved-games",
  "/tools/game-picker",
]);

type KitManifest = {
  nodes: Array<() => Promise<{ server?: { actions?: unknown } }>>;
  routes: Array<{
    id: string;
    page: { leaf: number } | null;
    endpoint: (() => Promise<Record<string, unknown>>) | null;
  }>;
};

async function installedRoutes() {
  const { manifest } = (await import(/* @vite-ignore */ inject("kitApp"))) as {
    manifest: KitManifest;
  };
  const routes: { method: string; path: string }[] = [];
  for (const { id, page, endpoint } of manifest.routes) {
    if (outsideFreeze.has(id) || id.startsWith("/__site/")) continue;
    const path =
      id === "/e/[key].md"
        ? EVENT_MARKDOWN_PATH
        : id === "/events/[key].ics"
          ? EVENT_CALENDAR_ROUTE
          : id.replace(/\[(\w+)\]/g, ":$1");
    if (page) {
      routes.push({ method: "GET", path });
      const { server } = await manifest.nodes[page.leaf]!();
      if (server?.actions) routes.push({ method: "POST", path });
    }
    if (!endpoint) continue;
    for (const method of Object.keys(await endpoint())) {
      if (method === "fallback") {
        routes.push({ method: "ALL", path });
      } else if (method === "POST" && id === "/events/[key]/[action]") {
        for (const route of KIT_MODERATOR_EVENT_ROUTES) {
          if ("dynamic" in route && route.dynamic.id === id) routes.push(route);
        }
      } else if (/^(GET|OPTIONS|PUT|POST|DELETE|PATCH)$/.test(method)) {
        routes.push({ method, path });
      }
    }
  }
  return routes;
}

describe("mounted route inventory", () => {
  it("matches the checked-in method, path and reviewed auth class", () => {
    assertRouteInventory(siteRouteInventory(), inventory);
  });

  it("has an endpoint-test reference and an exact parity/URL entry for every registration", () => {
    assertRouteReferences(inventory, tests, docs);
  });

  it("finds every frozen endpoint and action in the installed Kit manifest", async () => {
    const routes = await installedRoutes();
    // Hook-only admissions and the methods behind the RSVP wildcard are
    // checked on the wire below. They have no named Kit export.
    const expected = inventory.filter(
      ({ method, path }) =>
        !retiredMembers.includes(path) &&
        !(method === "POST" && path === "/members/:user") &&
        !((method === "PUT" || method === "DELETE") && path === "/events/:key/rsvp"),
    );
    assertRouteInventory(
      routeInventory([...routes, ...hookGates.map((path) => ({ method: "ALL", path }))]),
      expected,
    );
  });

  it.each(["/admin/missing", "/leaderboards/members", "/members/123/", "/profile"])(
    "keeps the guest access gate on %s",
    async (path) => {
      const response = await site.request(path, {}, env);
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe("/auth/discord");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    },
  );

  it("keeps the queue gate ahead of the moderator gate", async () => {
    const response = await site.request("/admin/queue/missing", {}, env);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: "preview_disabled" });
  });

  it.each(retiredMembers)("keeps %s a public miss", async (path) => {
    const response = await site.request(path, {}, env);
    expect(response.status).toBe(404);
    expect(response.headers.has("set-cookie")).toBe(false);
  });

  it("checks the profile form and RSVP wildcard before dispatching a write", async () => {
    const init = { method: "POST", headers: { origin: env.APP_URL, accept: "application/json" } };
    const profile = await site.request("/members/123", init, env);
    expect(profile.status).toBe(401);
    expect(await profile.json()).toMatchObject({ error: "unauthenticated" });
    const rsvp = await site.request("/events/spring-fete/rsvp", init, env);
    expect(rsvp.status).toBe(405);
    expect(rsvp.headers.get("allow")).toBe("PUT, DELETE");
  });

  it.each(["GET", "POST", "ALL"])(
    "fails clearly when a dummy %s route is added to the inventory",
    (method) => {
      const routes = [...siteRoutes(), { method, path: "/dummy-inventory-route" }];
      expect(() => assertRouteInventory(routeInventory(routes), inventory)).toThrow(
        `Added route: ${method} /dummy-inventory-route`,
      );
      expect(() => assertRouteInventory(routeInventory(routes), inventory)).toThrow(
        "Update test/fixtures/route-inventory.json",
      );
    },
  );

  it("detects removal of the moderator gate", () => {
    const withoutGate = siteRoutes().filter(
      ({ method, path }) => !(method === "ALL" && path === "/admin/*"),
    );
    expect(() => assertRouteInventory(routeInventory(withoutGate), inventory)).toThrow(
      "Auth changed: GET /admin: moderator -> public",
    );
  });
});
