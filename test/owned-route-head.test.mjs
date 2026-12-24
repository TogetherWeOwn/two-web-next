import { readdirSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySessionStore } from "../src/sessions";
import { with_request_store } from "../web/node_modules/@sveltejs/kit/src/exports/internal/server/index.js";
import { cookieFor, env as secrets, MEMBER, MODERATOR } from "./helpers/member-data";

const ORIGIN = "http://127.0.0.1:8787";
const setup = vi.hoisted(() => ({ vars: {}, flags: false, manifest: undefined }));

vi.mock("cloudflare:workers", () => {
  const flag = /^KIT_ROUTE_|^KIT_PARITY_FIXTURE_|_ENABLED$/;
  return {
    env: new Proxy(
      {},
      { get: (_, key) => setup.vars[key] ?? (setup.flags && flag.test(key) ? "true" : undefined) },
    ),
    waitUntil: vi.fn(),
  };
});
vi.mock("$app/server", async () => ({
  getRequestEvent: (
    await import("../web/node_modules/@sveltejs/kit/src/exports/internal/server/index.js")
  ).getRequestEvent,
}));
vi.mock("../src/kit-access-sink", () => ({ kitAccessSink: () => async () => async () => {} }));
vi.mock("../src/route-ownership", async (original) => {
  const actual = await original();
  const dispatch = (event, deps) =>
    actual.dispatchHookRequest(event, { ...deps, manifest: setup.manifest });
  return { ...actual, dispatchHookRequest: vi.fn(dispatch) };
});

import { dispatchHookRequest, ROUTE_MANIFEST } from "../src/route-ownership";
import { handle } from "../web/src/hooks.server";

const routesDir = fileURLToPath(new URL("../web/src/routes/", import.meta.url));
const routeIds = [
  ...new Set(
    readdirSync(routesDir, { recursive: true, withFileTypes: true })
      .filter(({ name }) => name === "+page.svelte" || name === "+server.ts")
      .map(({ parentPath }) => `/${relative(routesDir, parentPath)}`),
  ),
];
const params = {
  "...path": "synthetic-missing",
  action: "cancel",
  filename: "co1234.jpg",
  id: "42",
  identity: "member",
  key: "01J00000000000000000000015",
  signal: "unknown-signal",
  size: "t_cover_big",
  slug: "known-game",
  store: "steam",
  user: MEMBER.userId,
};
const examplePath = (id) => id.replace(/\[([^\]]+)\]/g, (_, name) => params[name]);
const routeIdOf = ({ path, dynamic }) => {
  const id = dynamic?.id ?? path.replace(/:(\w+)/g, "[$1]");
  if (routeIds.includes(id)) return id;
  return routeIds.find((candidate) =>
    new RegExp(`^${candidate.replace(/\[\w+\]/g, "[^/]+")}$`).test(path),
  );
};
// Kit's own route tree, plus the manifest's literal paths under a dynamic route (/hotzones/joins).
const routes = new Map(routeIds.map((id) => [examplePath(id), id]));
for (const entry of ROUTE_MANIFEST)
  if (!entry.path.includes(":")) routes.set(entry.path, routeIdOf(entry));

// Kit renders these for GET only. HEAD goes to Hono, which refuses each actor with its own status.
const GET_ONLY = {
  "/admin/attendance": { guest: 302, member: 403, moderator: 404 },
  "/admin/queue/failed/[id]/preview": { guest: 404, member: 404, moderator: 404 },
};
const CATALOG = routeIds.filter((id) => /^\/(?:games|deals)/.test(id));

const sessions = createMemorySessionStore();
const resolve = vi.fn(
  async ({ request }) =>
    new Response(
      request.method === "HEAD" ? null : "<!doctype html><html><body>kit</body></html>",
      { headers: { "content-type": "text/html" } },
    ),
);

async function send(method, path, id, { actor, data = false } = {}) {
  resolve.mockClear();
  const headers = { host: new URL(ORIGIN).host };
  if (actor) headers.cookie = await cookieFor(sessions, actor);
  const request = new Request(`${ORIGIN}${path}${data ? "/__data.json" : ""}`, { method, headers });
  const event = {
    request,
    url: new URL(path, ORIGIN),
    route: { id },
    locals: {},
    isDataRequest: data,
    tracing: {},
    fetch: async () => new Response("<!doctype html><title>site page</title>"),
  };
  const response = await with_request_store({ event, state: {} }, () => handle({ event, resolve }));
  const compared = new Headers(response.headers);
  // Only a GET renews or consumes cookies, and an OAuth start draws a new state each time.
  for (const name of ["x-request-id", "set-cookie"]) compared.delete(name);
  const location = compared.get("location");
  if (location) compared.set("location", location.replace(/([?&]state=)[^&]+/, "$1STATE"));
  // A refusal without a body has no media type.
  if (response.status === 404) compared.delete("content-type");
  return {
    body: await response.text(),
    outcome: {
      status: response.status,
      rendered: resolve.mock.calls.length,
      headers: Object.fromEntries(compared),
    },
  };
}

const enabledManifest = ROUTE_MANIFEST.map((entry) => ({ ...entry, enabled: true }));
function configure({ flags, manifest }) {
  setup.vars = { ...secrets, APP_URL: ORIGIN, SESSION_STORE: sessions };
  Object.assign(setup, { flags, manifest });
}

beforeEach(() => {
  // A cached response counts its max-age down, so GET and HEAD must share one instant.
  vi.useFakeTimers({ toFake: ["Date"] });
  for (const level of ["log", "info", "warn", "error"])
    vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => vi.useRealTimers());

describe("HEAD on every owned route", () => {
  const actors = [
    ["guest", undefined],
    ["member", MEMBER],
    ["moderator", MODERATOR],
  ];
  const modes = [
    ["shipped manifest, features on", { flags: true }],
    ["whole manifest enabled", { flags: true, manifest: enabledManifest }],
    ["features off", { flags: false }],
  ];

  it("reaches Kit for every GET in the manifest, the route families and the catalog", async () => {
    configure({ flags: true, manifest: enabledManifest });
    await send("HEAD", "/", "/");
    const { apiFamilies } = dispatchHookRequest.mock.lastCall[1];
    const families = apiFamilies.filter(({ flag }) => flag === "true");
    const owned = [...ROUTE_MANIFEST, ...families.flatMap((family) => family.routes)]
      .filter(({ method }) => method === "GET")
      .map(routeIdOf);
    expect(owned).not.toContain(undefined);
    const missed = [];
    for (const [path, id] of routes) {
      if (!owned.includes(id) && !CATALOG.includes(id)) continue;
      const { outcome } = await send("HEAD", path, id, { actor: MODERATOR });
      const renderer = outcome.headers["x-two-renderer"];
      if (renderer !== "kit" || outcome.status !== 200)
        missed.push(`${path} ${outcome.status} ${renderer}`);
    }
    // Kit owns the refusal of a signal that does not exist.
    expect(missed).toEqual(["/hotzones/unknown-signal 404 kit"]);
  });

  describe.each(modes)("%s", (_mode, mode) => {
    it.each(actors)("answers a %s like GET, without a body", async (name, actor) => {
      configure(mode);
      for (const [path, id] of routes)
        for (const data of [false, true]) {
          const get = await send("GET", path, id, { actor, data });
          const head = await send("HEAD", path, id, { actor, data });
          const label = `${path}${data ? "/__data.json" : ""}`;
          expect(head.body, label).toBe("");
          const refusal = GET_ONLY[id]?.[name];
          if (refusal) expect(head.outcome, label).toMatchObject({ status: refusal, rendered: 0 });
          else expect(head.outcome, label).toEqual(get.outcome);
        }
    });
  });

  it("keeps admin pages behind the moderator check", async () => {
    configure({ flags: true });
    const admin = ROUTE_MANIFEST.filter(({ path }) => /^\/admin(?:\/|$)/.test(path));
    expect(admin.length).toBeGreaterThan(0);
    for (const entry of admin) {
      const id = routeIdOf(entry);
      const statuses = [];
      for (const [, actor] of actors)
        statuses.push((await send("HEAD", examplePath(id), id, { actor })).outcome.status);
      expect(statuses, id).toEqual([302, 403, 200]);
    }
  });

  it("keeps the catalog closed when it is off, and to every other method", async () => {
    const closed = { status: 404, rendered: 0 };
    for (const id of CATALOG) {
      const path = examplePath(id);
      configure({ flags: false });
      expect((await send("HEAD", path, id)).outcome, path).toMatchObject(closed);
      configure({ flags: true });
      expect((await send("HEAD", path, id, { data: true })).outcome, path).toMatchObject(closed);
      for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"])
        expect((await send(method, path, id)).outcome, `${method} ${path}`).toMatchObject(closed);
    }
  });
});
