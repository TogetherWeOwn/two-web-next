import { drizzle } from "drizzle-orm/pg-proxy";
import { Context } from "hono";
import { expect, it, vi } from "vitest";
import { fetchKitEventForm } from "../src/admin/event-form";
import type { RenderTransitionRefusal } from "../src/admin/error-pages";
import type { RenderEventEditorRefusal } from "../src/admin/event-editor-refusal";
import { fetchKitFeaturedAction } from "../src/admin/featured-actions";
import { fetchKitFeaturedLegacy } from "../src/admin/kit-featured-legacy";
import {
  adminFormPath,
  admitsKitAdmin,
  kitAdminAdmission,
  privateAdminResponse,
  usesKitDefaultAction,
} from "../src/admin/kit-serving";
import { memberReadActive } from "../src/member-reads";
import { STAGING_APP_URL } from "../src/qa";
import {
  type HookDispatchDeps,
  dispatchHookRequest,
  KIT_RENDERER_HEADER,
  ROUTE_MANIFEST,
} from "../src/route-ownership";
import { createMemorySessionStore } from "../src/sessions";
import { MEMBER, MODERATOR, cookieFor, env as baseEnv } from "./helpers/member-data";

const loopback = "http://127.0.0.1:8787";
const cutover = "https://two-web-kit-cutover-proof-101-1.fixture.workers.dev";
const operator = "/admin/ops-overrides";
const events = "/admin/events";
const env = { ...baseEnv, APP_URL: loopback };

it.each([
  [loopback, operator, "true", false, true],
  [STAGING_APP_URL, operator, "true", false, true],
  ["https://togetherweown.com", operator, "true", false, false],
  ["https://other.example", operator, "true", false, false],
  [loopback, operator, undefined, false, false],
  [loopback, operator, "True", false, false],
  [loopback, operator, "true", true, false],
  [loopback, operator + "/", "true", false, false],
  [loopback, "/admin/%6fps-overrides", "true", false, false],
] as const)(
  "checks literal admin admission for %s %s flag %s data %s",
  (app, path, flag, data, expected) => {
    const url = new URL(path, app);
    expect(admitsKitAdmin(new Request(url), url, data, app, flag)).toBe(expected);
  },
);

it("requires the original path, origin and mounted form ID", () => {
  const request = new Request(loopback + operator);
  expect(admitsKitAdmin(request, new URL(loopback + events), false, loopback, "true")).toBe(false);
  expect(
    admitsKitAdmin(request, new URL(STAGING_APP_URL + operator), false, loopback, "true"),
  ).toBe(false);
  expect(admitsKitAdmin(request, new URL(request.url), false, STAGING_APP_URL, "true")).toBe(false);
  expect(adminFormPath(events, "/admin/[...action]")).toBeUndefined();
  expect(adminFormPath(events, events)).toBe(events);
  expect(adminFormPath(events + "/seed-calendar-01/publish", "/admin/events/[key]/publish")).toBe(
    events + "/:key/publish",
  );
  expect(adminFormPath(events + "/%30/publish")).toBeUndefined();
});

const featuredBookmarks = "/admin/featured-contents";
const featuredEditRoute = `${featuredBookmarks}/[id]/edit`;

it.each([
  ["GET", featuredBookmarks, featuredBookmarks, "/admin/featured"],
  ["GET", `${featuredBookmarks}/create`, `${featuredBookmarks}/create`, "/admin/featured/new"],
  ["GET", `${featuredBookmarks}/91/edit`, featuredEditRoute, "/admin/featured/27"],
  ["HEAD", `${featuredBookmarks}/91/edit`, featuredEditRoute, "/admin/featured/27"],
])("serves the guarded Kit bookmark %s %s", async (method, path, routeId, location) => {
  const store = createMemorySessionStore();
  const query = vi.fn(async (_statement: string, _params: unknown[]) => {
    expect(memberReadActive()).toBe(true);
    return { rows: [[27]] };
  });
  const bindings = {
    ...env,
    KIT_ROUTE_ADMIN: "true",
    SESSION_STORE: store,
    ADMIN_DB: drizzle(query),
  };
  const honoFetch = vi.fn(async () => new Response(null, { status: 404 }));
  for (const [cookie, status] of [
    [undefined, 302],
    [await cookieFor(store, MEMBER), 403],
    [await cookieFor(store, MODERATOR), 301],
  ] as const) {
    const request = new Request(`${loopback}${path}?next=%2Felsewhere`, {
      method,
      headers: cookie ? { cookie } : {},
    });
    const event = { request, url: new URL(request.url), route: { id: routeId }, locals: {} };
    const response = await dispatchHookRequest(event, {
      appUrl: loopback,
      admin: {
        env: bindings,
        completeForm: () => {
          throw new Error("unexpected form submission");
        },
      },
      honoFetch,
      resolve: async (owned) =>
        fetchKitFeaturedLegacy(
          owned.request,
          bindings,
          (owned.locals as { requestId: string }).requestId,
        ),
    });
    expect(response.status).toBe(status);
    expect(response.headers.get("x-two-renderer")).toBe("kit");
    expect(response.headers.get("location")).toBe(
      status === 301 ? location : status === 302 ? "/auth/discord" : null,
    );
    expect(response.headers.get("cache-control")).toContain("no-store");
    const cookies = response.headers.getSetCookie();
    if (status === 302) {
      expect(cookies[0]).toMatch(/^__Host-two_login_intended=/);
    } else if (method === "GET" && status === 301) {
      expect(cookies[0]).toMatch(/^__Host-two_session=/);
      expect(cookies[0]?.split(";", 1)[0]).not.toBe(cookie);
    } else {
      expect(cookies).toEqual([]);
    }
    if (method === "HEAD" || status === 301) expect(await response.text()).toBe("");
    if (status !== 301) expect(query).not.toHaveBeenCalled();
  }
  expect(honoFetch).not.toHaveBeenCalled();
  if (routeId === featuredEditRoute) {
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.slice(0, 2)).toEqual([
      'select "id" from "featured_contents" where "featured_contents"."legacy_id" = $1',
      ["91"],
    ]);
  } else expect(query).not.toHaveBeenCalled();
});

it("keeps a classified featured bookmark outage inside the moderator read boundary", async () => {
  const store = createMemorySessionStore();
  const cookie = await cookieFor(store, MODERATOR);
  const request = new Request(`${loopback}${featuredBookmarks}/91/edit`, {
    method: "HEAD",
    headers: { cookie, accept: "application/json" },
  });
  const query = vi.fn(async () => {
    throw Object.assign(new Error("Fixture statement timeout"), {
      name: "PostgresError",
      code: "57014",
    });
  });
  const bindings = { ...env, SESSION_STORE: store, ADMIN_DB: drizzle(query) };
  const response = await fetchKitFeaturedLegacy(request, bindings, "0123456789abcdef");
  expect(query).toHaveBeenCalledTimes(1);
  expect(response.status).toBe(503);
  expect(response.headers.get("content-type")).toMatch(/^application\/json\b/);
  expect(response.headers.get("retry-after")).toBe("60");
  expect(response.headers.get("vary")).toContain("Accept");
  expect(response.headers.get("location")).toBeNull();
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(await response.text()).toBe("");
});

it.each([
  { origin: loopback, owned: true },
  { origin: STAGING_APP_URL, owned: true },
  { origin: "https://togetherweown.com", owned: false },
  { origin: "https://togetherweown.com", ember: "true", owned: true },
  { origin: cutover, ember: "True", owned: false },
  { origin: cutover, ember: "true", owned: true },
  { origin: "https://other.example", ember: "true", owned: false },
  { origin: loopback, requestOrigin: "http://127.0.0.1:8788", owned: false },
  { origin: loopback, host: "untrusted.example", owned: false },
  { origin: loopback, flag: null, owned: false },
  { origin: STAGING_APP_URL, flag: "false", owned: false },
  { origin: loopback, flag: "True", owned: false },
  { origin: loopback, method: "POST", owned: false },
  { origin: loopback, path: `${featuredBookmarks}/91.2/edit`, owned: false },
  { origin: loopback, path: `${featuredBookmarks}/%39/edit`, owned: false },
  { origin: loopback, path: `${featuredBookmarks}/%ZZ/edit`, owned: false },
  { origin: loopback, path: `${featuredBookmarks}/91/edit/`, owned: false },
  { origin: loopback, isDataRequest: true, owned: false },
  { origin: loopback, path: `${featuredBookmarks}/91/edit/__data.json`, owned: false },
  { origin: loopback, routeId: "/admin/[...action]", owned: false },
])("routes literal featured bookmarks through Admin admission (%j)", async (mode) => {
  const {
    origin,
    requestOrigin = origin,
    host,
    path = `${featuredBookmarks}/91/edit`,
    method = "HEAD",
    routeId = featuredEditRoute,
    flag = "true",
    ember,
    isDataRequest = false,
    owned,
  } = mode;
  const url = new URL(path, requestOrigin);
  const request = new Request(url, { method, headers: { host: host ?? url.host } });
  const resolve = vi.fn(async () => new Response(null, { status: 301 }));
  const honoFetch = vi.fn(async () => new Response(null, { status: 404 }));
  const response = await dispatchHookRequest(
    { request, url, route: { id: routeId }, isDataRequest },
    {
      appUrl: origin,
      kitRouteEmberPages: ember,
      admin: {
        env: { ...env, APP_URL: origin, KIT_ROUTE_ADMIN: flag ?? undefined },
        completeForm: () => {
          throw new Error("unexpected form submission");
        },
      },
      resolve,
      honoFetch,
    },
  );
  expect(response.status).toBe(owned ? 301 : 404);
  expect(response.headers.get(KIT_RENDERER_HEADER)).toBe(owned ? "kit" : null);
  expect(resolve).toHaveBeenCalledTimes(owned ? 1 : 0);
  expect(honoFetch).toHaveBeenCalledTimes(owned ? 0 : 1);
  if (!owned) expect(honoFetch).toHaveBeenCalledWith(request);
});

const legacyCreate = `${events}/create`;

it.each([
  { origin: loopback, owned: true },
  { origin: STAGING_APP_URL, method: "HEAD", owned: true },
  { origin: "https://togetherweown.com", owned: false },
  { origin: "https://togetherweown.com", ember: "true", owned: true },
  { origin: cutover, ember: "True", owned: false },
  { origin: cutover, ember: "true", owned: true },
  { origin: "https://other.example", ember: "true", owned: false },
  { origin: loopback, requestOrigin: "http://127.0.0.1:8788", owned: false },
  { origin: loopback, flag: null, owned: false },
  { origin: loopback, flag: "True", owned: false },
  { origin: STAGING_APP_URL, flag: "false", owned: false },
  { origin: loopback, path: `${events}/%63reate`, owned: false },
  { origin: loopback, path: `${events}/cre%ZZate`, owned: false },
  { origin: loopback, path: `${legacyCreate}/`, owned: false },
  { origin: loopback, path: `${legacyCreate}/__data.json`, owned: false },
  { origin: loopback, isDataRequest: true, owned: false },
  { origin: loopback, routeId: `${events}/[key]`, owned: false },
  { origin: loopback, method: "PUT", owned: false },
])("routes the literal legacy event create redirect through Admin admission (%j)", async (mode) => {
  const {
    origin,
    requestOrigin = origin,
    path = legacyCreate,
    routeId = legacyCreate,
    method = "GET",
    flag = "true",
    ember,
    isDataRequest = false,
    owned,
  } = mode;
  const request = new Request(`${requestOrigin}${path}?ignored=1`, { method });
  const resolve = vi.fn(async () => new Response("", { status: 301 }));
  const honoFetch = vi.fn(async () => new Response("fallback", { status: 404 }));
  const result = await dispatchHookRequest(
    { request, url: new URL(request.url), route: { id: routeId }, isDataRequest },
    {
      appUrl: origin,
      kitRouteEmberPages: ember,
      admin: {
        env: { ...env, APP_URL: origin, KIT_ROUTE_ADMIN: flag ?? undefined },
        completeForm: () => {
          throw new Error("unexpected form submission");
        },
      },
      sessionFor: async () => ({
        status: "authenticated",
        session: { ...MODERATOR, avatar: null, moderator: true },
        returnTo: null,
        joinResult: null,
        expiredWrite: null,
      }),
      resolve,
      honoFetch,
    },
  );
  expect(result.status).toBe(owned ? 301 : 404);
  expect(result.headers.get(KIT_RENDERER_HEADER)).toBe(owned ? "kit" : null);
  expect(resolve).toHaveBeenCalledTimes(owned ? 1 : 0);
  expect(honoFetch).toHaveBeenCalledTimes(owned ? 0 : 1);
  if (!owned) expect(honoFetch).toHaveBeenCalledWith(request);
});

it.each([legacyCreate, `${events}/:key`])(
  "keeps the legacy event create endpoint behind Admin admission when %s is enabled",
  async (path) => {
    const request = new Request(`${loopback}${legacyCreate}`);
    const resolve = vi.fn(async () => new Response());
    const honoFetch = vi.fn(async () => new Response());
    await dispatchHookRequest(
      { request, url: new URL(request.url), route: { id: legacyCreate } },
      {
        appUrl: loopback,
        manifest: ROUTE_MANIFEST.filter(
          (entry) => entry.method === "GET" && entry.path === path,
        ).map((entry) => ({ ...entry, enabled: true })),
        resolve,
        honoFetch,
      },
    );
    expect(honoFetch).toHaveBeenCalledExactlyOnceWith(request);
    expect(resolve).not.toHaveBeenCalled();
  },
);

it("registers the exact event duplication path on its dedicated endpoint", () => {
  const path = `${events}/seed-calendar-01/duplicate`;
  const id = `${events}/[key]/duplicate`;
  expect(adminFormPath(path, id)).toBe(`${events}/:key/duplicate`);
  expect(adminFormPath(path, "/admin/[...action]")).toBeUndefined();
  expect(adminFormPath(path, `${events}/[key]`)).toBeUndefined();
  expect(adminFormPath(`${path}/`, id)).toBeUndefined();
  expect(adminFormPath(`${events}/seed-calendar-01/duplicate/extra`, id)).toBeUndefined();
});

it.each(["guest", "unknown", "member", "moderator"] as const)(
  "admits %s via shared session state",
  async (role) => {
    const request = new Request(loopback + events);
    const context = new Context(request, { env, path: events });
    const result = await kitAdminAdmission(context, async () => ({
      status: role === "member" || role === "moderator" ? "authenticated" : role,
      session: { ...MODERATOR, avatar: null, moderator: role === "moderator" },
      returnTo: null,
      joinResult: null,
      expiredWrite: null,
    }));
    if (role === "moderator")
      expect(result).toMatchObject({ kind: "pass", actor: { id: MODERATOR.userId } });
    else
      expect(result).toMatchObject({
        kind: "refused",
        response: { status: { guest: 302, unknown: 503, member: 403 }[role] },
      });
  },
);

it("refuses a throwing session bridge and logs only the error class", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const context = new Context(new Request(loopback + events), { env, path: events });
    const result = await kitAdminAdmission(context, async () => {
      throw new TypeError("test detail");
    });
    expect(result).toMatchObject({ kind: "refused", response: { status: 503 } });
    expect(warn).toHaveBeenCalledWith("kit admin session bridge unavailable", {
      exception: "TypeError",
    });
  } finally {
    warn.mockRestore();
  }
});

it("distinguishes native default form submissions and enforces private HEAD", async () => {
  const form = () => ({ method: "POST", body: new URLSearchParams() });
  expect(usesKitDefaultAction(new Request(loopback + events, form()))).toBe(true);
  expect(usesKitDefaultAction(new Request(loopback + events + "?/save", form()))).toBe(false);
  expect(usesKitDefaultAction(new Request(loopback + events))).toBe(false);
  const head = privateAdminResponse(
    new Request(loopback + operator, { method: "HEAD" }),
    new Response("record", {
      headers: { etag: '"fixture"', "cache-control": "public, max-age=3600" },
    }),
  );
  expect(await head.text()).toBe("");
  expect(head.headers.get("etag")).toBeNull();
  expect(head.headers.get("cache-control")).toBe("private, no-store");
});

it("opens only exact POST form controllers and keeps shared refusal behavior", async () => {
  const actor = { id: MODERATOR.userId, username: MODERATOR.username };
  const id = "0123456789abcdef";
  const update = `${loopback}${events}/seed-calendar-01`;
  expect((await fetchKitEventForm(new Request(update), env, actor, id)).status).toBe(404);
  expect(
    (await fetchKitEventForm(new Request(loopback + operator, { method: "POST" }), env, actor, id))
      .status,
  ).toBe(404);
  const post = new Request(update, { method: "POST", body: new URLSearchParams() });
  expect((await fetchKitFeaturedAction(post, env, actor, id)).status).toBe(404);
});

const eventActions = ["publish", "cancel", "duplicate", "rsvp-pause", "rsvp-reopen"];
it.each(eventActions)("admits only the exact %s POST", async (action) => {
  const path = `/admin/events/seed-calendar-01/${action}`;
  const route = { id: `/admin/events/[key]/${action}` };
  expect(adminFormPath(path, route.id)).toBe(`/admin/events/:key/${action}`);
  expect(adminFormPath(path, "/admin/[...action]")).toBeUndefined();
  const actor = { id: MODERATOR.userId, username: MODERATOR.username };
  const context = (request: Request) => ({ request, url: new URL(request.url), route });
  const request = (method: string, suffix = "", origin = loopback, body?: BodyInit) =>
    new Request(`${loopback}${path}${suffix}`, { method, headers: { origin }, body });
  const requestId = "0123456789abcdef";
  expect((await fetchKitEventForm(request("GET"), env, actor, requestId)).status).toBe(404);
  expect(
    (
      await fetchKitEventForm(
        new Request(`${loopback}${path.replace("seed", "%73eed")}`, { method: "POST" }),
        env,
        actor,
        requestId,
      )
    ).status,
  ).toBe(404);

  const honoFetch = vi.fn(async () => new Response("fallback"));
  const resolve = vi.fn<HookDispatchDeps["resolve"]>(({ locals }) => {
    const { runAdminEventEditorAction, runAdminCancel, runAdminRsvpForm } = locals as {
      runAdminEventEditorAction: (renderRefusal: RenderEventEditorRefusal) => Promise<Response>;
      runAdminCancel: (renderRefusal: RenderTransitionRefusal) => Promise<Response>;
      runAdminRsvpForm: () => Promise<Response>;
    };
    if (action === "publish" || action === "cancel" || action === "duplicate") {
      const run = action === "cancel" ? runAdminCancel : runAdminEventEditorAction;
      return run(async () => {
        throw new Error("An oversized body reached transition validation");
      });
    }
    return runAdminRsvpForm();
  });
  const journey = { returnTo: null, joinResult: null, expiredWrite: null };
  const sessionFor = vi.fn<NonNullable<HookDispatchDeps["sessionFor"]>>(async () => ({
    ...journey,
    status: "guest",
    session: null,
  }));
  const throttleStore = vi.fn(async () => null);
  const bindings = { ...env, KIT_ROUTE_ADMIN: "true", THROTTLE_STORE: throttleStore };
  const deps = {
    appUrl: loopback,
    featuredImageHosts: "",
    honoFetch,
    resolve,
    sessionFor,
    admin: {
      env: bindings,
      completeForm: () => {
        throw new Error("Dedicated event action endpoints do not use a page action");
      },
    },
  } satisfies HookDispatchDeps;
  for (const fallback of [
    request("GET"),
    request("POST", "/"),
    request("POST", "/extra"),
    new Request(`${loopback}${path.replace("seed", "%73eed")}`, { method: "POST" }),
  ]) {
    expect(await (await dispatchHookRequest(context(fallback), deps)).text()).toBe("fallback");
    expect(honoFetch).toHaveBeenLastCalledWith(fallback);
  }
  const off = request("POST");
  await dispatchHookRequest(context(off), {
    ...deps,
    admin: { ...deps.admin, env: { ...env, KIT_ROUTE_ADMIN: "false" } },
  });
  expect(honoFetch).toHaveBeenLastCalledWith(off);
  const cross = await dispatchHookRequest(
    context(request("POST", "", "https://other.example")),
    deps,
  );
  expect(cross.status).toBe(403);
  expect(resolve).not.toHaveBeenCalled();
  expect(sessionFor).not.toHaveBeenCalled();

  const guest = await dispatchHookRequest(context(request("POST")), deps);
  expect(guest.status).toBe(303);
  expect(guest.headers.get("location")).toBe(
    "/auth/recover?next=%2Fadmin%2Fevents%2Fseed-calendar-01",
  );
  expect(guest.headers.get("x-two-renderer")).toBe("kit");
  expect(sessionFor).toHaveBeenCalledOnce();
  expect(resolve).not.toHaveBeenCalled();

  sessionFor.mockResolvedValue({
    ...journey,
    status: "authenticated",
    session: {
      userId: MODERATOR.userId,
      username: MODERATOR.username,
      avatar: null,
      moderator: true,
      member: true,
    },
  });
  const overCap = request("POST", "", loopback, new URLSearchParams({ pad: "x".repeat(4093) }));
  expect((await dispatchHookRequest(context(overCap), deps)).status).toBe(413);
  expect(resolve).toHaveBeenCalledOnce();
  expect(throttleStore).not.toHaveBeenCalled();
});

const adminOwnershipCases = [
  { origin: loopback, owned: true },
  { origin: STAGING_APP_URL, owned: true },
  { origin: STAGING_APP_URL, family: "false", owned: false },
  { origin: loopback, family: "TRUE", owned: false },
  { origin: loopback, method: "GET", owned: false },
  { origin: loopback, trailingSlash: true, owned: false },
  { origin: loopback, encoded: true, owned: false },
  { origin: loopback, host: "untrusted.example", owned: false },
  { origin: loopback, isDataRequest: true, owned: false },
  { origin: loopback, routeId: null, owned: false },
  { origin: loopback, routeId: "/admin/[...action]", owned: false },
  { origin: "https://togetherweown.com", ember: "false", owned: false },
  { origin: "https://togetherweown.com", ember: "true", owned: true },
  { origin: cutover, ember: "false", owned: false },
  { origin: cutover, ember: "true", owned: true },
  { origin: "https://untrusted.example", ember: "true", owned: false },
];

it.each(
  [
    { path: "/admin/featured/12/delete", route: "/admin/featured/[id]/delete" },
    { path: "/admin/featured/12/unpublish", route: "/admin/featured/[id]/unpublish" },
    { path: "/admin/events/12/publish", route: "/admin/events/[key]/publish" },
    { path: "/admin/events/12/cancel", route: "/admin/events/[key]/cancel" },
    { path: "/admin/events/12/duplicate", route: "/admin/events/[key]/duplicate" },
  ].flatMap((binding) => adminOwnershipCases.map((entry) => ({ ...binding, ...entry }))),
)(
  "routes the form through the existing Admin ownership gate (%j)",
  async ({
    origin,
    family = "true",
    ember,
    path,
    route,
    trailingSlash,
    encoded,
    host,
    method = "POST",
    isDataRequest = false,
    routeId = route,
    owned,
  }) => {
    const url = new URL(encoded ? path.replace("/12/", "/%312/") : path, origin);
    if (trailingSlash) url.pathname += "/";
    const request = new Request(url, { method, headers: { origin, host: host ?? url.host } });
    const sessionFor = vi.fn(async () => ({
      status: "guest" as const,
      session: null,
      returnTo: null,
      joinResult: null,
      expiredWrite: null,
    }));
    const honoFetch = vi.fn(async () => new Response(null, { status: 303 }));
    const resolve = vi.fn(async () => new Response(null, { status: 500 }));
    const response = await dispatchHookRequest(
      { request, url, route: { id: routeId }, isDataRequest },
      {
        appUrl: origin,
        kitRouteEmberPages: ember,
        admin: {
          env: {
            ...baseEnv,
            APP_URL: origin,
            KIT_ROUTE_ADMIN: family,
          },
          completeForm: () => {
            throw new Error("Guest reached the admin form");
          },
        },
        sessionFor,
        honoFetch,
        resolve,
      },
    );
    expect(response.status).toBe(303);
    expect(response.headers.get(KIT_RENDERER_HEADER)).toBe(owned ? "kit" : null);
    expect(sessionFor).toHaveBeenCalledTimes(owned ? 1 : 0);
    expect(honoFetch).toHaveBeenCalledTimes(owned ? 0 : 1);
    expect(resolve).not.toHaveBeenCalled();
  },
);
