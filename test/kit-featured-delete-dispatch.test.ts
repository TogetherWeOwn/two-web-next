import { expect, it, vi } from "vitest";
import { fetchKitEventForm } from "../src/admin/event-form";
import { BODY_LIMIT_BYTES } from "../src/body-limit";
import { STAGING_APP_URL } from "../src/qa";
import { type HookDispatchDeps, dispatchHookRequest } from "../src/route-ownership";
import { env as baseEnv, MODERATOR } from "./helpers/member-data";

const loopback = "http://127.0.0.1:8787";
const apex = "https://togetherweown.com";
const cutover = "https://two-web-kit-cutover-proof-101-1.fixture.workers.dev";
const path = "/admin/featured/42/delete";
const deleteRoute = "/admin/featured/[id]/delete";

it.each([
  { name: "Admin on at HTTP loopback", owned: true },
  { name: "Admin on at canonical staging", appUrl: STAGING_APP_URL, owned: true },
  { name: "Admin unset at staging", appUrl: STAGING_APP_URL, adminFlag: null },
  { name: "Admin off at loopback", adminFlag: "false" },
  { name: "nonliteral Admin flag", adminFlag: "True" },
  { name: "production before Ember cutover", appUrl: apex },
  { name: "production during Admin cutover", appUrl: apex, ember: "true", owned: true },
  { name: "isolated proof before Ember cutover", appUrl: cutover },
  { name: "isolated proof during Admin cutover", appUrl: cutover, ember: "true", owned: true },
  { name: "foreign origin", appUrl: "https://foreign.invalid", ember: "true" },
  { name: "mismatched Host", host: "foreign.invalid" },
  { name: "wrong HTTP method", method: "DELETE" },
  { name: "old Admin action route id", routeId: "/admin/[...action]" },
  { name: "wrong Kit route id", routeId: "/[...path]" },
  { name: "encoded action segment", routePath: "/admin/featured/42/%64elete" },
  { name: "encoded ID", routePath: "/admin/featured/%34%32/delete" },
  { name: "trailing slash", routePath: path + "/" },
  { name: "Kit data request", isDataRequest: true },
  { name: "sibling create", routePath: "/admin/featured", routeId: "/admin/featured", owned: true },
  {
    name: "sibling update",
    routePath: "/admin/featured/42",
    routeId: "/admin/featured/[id]",
    owned: true,
  },
])("routes featured forms with $name", async ({ adminFlag = "true", ...test }) => {
  const appUrl = test.appUrl ?? loopback;
  const url = new URL(test.routePath ?? path, appUrl);
  const request = new Request(url, {
    method: test.method ?? "POST",
    headers: { host: test.host ?? url.host, origin: appUrl },
    body: new URLSearchParams(),
  });
  const hono = new Response(null, { status: 418 });
  const honoFetch = vi.fn(async () => hono);
  const sessionFor = vi.fn(async () => ({
    status: "authenticated" as const,
    session: { ...MODERATOR, avatar: null, moderator: false },
    returnTo: null,
    joinResult: null,
    expiredWrite: null,
  }));
  const resolve = vi.fn(async () => new Response());
  const response = await dispatchHookRequest(
    {
      request,
      url,
      route: { id: test.routeId ?? deleteRoute },
      isDataRequest: test.isDataRequest,
    },
    {
      appUrl,
      kitRouteEmberPages: test.ember,
      admin: {
        env: {
          ...baseEnv,
          APP_URL: appUrl,
          KIT_ROUTE_ADMIN: adminFlag ?? undefined,
        },
        completeForm: () => {
          throw new Error("a non-moderator reached the form");
        },
      },
      honoFetch,
      sessionFor,
      resolve,
    },
  );
  expect(resolve).not.toHaveBeenCalled();
  if (test.owned) {
    expect(response.status).toBe(403);
    expect(response.headers.get("x-two-renderer")).toBe("kit");
    expect(sessionFor).toHaveBeenCalledOnce();
    expect(honoFetch).not.toHaveBeenCalled();
  } else {
    expect(response).toBe(hono);
    expect(honoFetch).toHaveBeenCalledExactlyOnceWith(request);
    expect(sessionFor).not.toHaveBeenCalled();
  }
});

it.each([
  ["/admin/featured", "/admin/featured", "featured"],
  ["/admin/featured/42", "/admin/featured/[id]", "featured"],
  ["/admin/featured/42/delete", deleteRoute, "action"],
  ["/admin/featured/42/unpublish", "/admin/featured/[id]/unpublish", "action"],
] as const)("keeps both Kit submission paths for %s", async (path, routeId, bodyClass) => {
  const endpoint = bodyClass === "action";
  const throttleStore = vi.fn(async () => null);
  const env = {
    ...baseEnv,
    APP_URL: loopback,
    KIT_ROUTE_ADMIN: "true",
    THROTTLE_STORE: throttleStore,
  };
  const url = loopback + path;
  const requestId = "0123456789abcdef";
  const actor = { id: MODERATOR.userId, username: MODERATOR.username };
  const form = (body: BodyInit, query = "") =>
    new Request(url + query, {
      method: "POST",
      headers: { origin: loopback, accept: "text/html", "cf-ray": requestId },
      body,
    });
  const unrelated = await fetchKitEventForm(form(new URLSearchParams()), env, actor, requestId);
  expect(unrelated.status).toBe(404);

  const completeForm = vi.fn(() => {
    throw new Error("Kit action completed");
  });
  const resolve = vi.fn<HookDispatchDeps["resolve"]>(async ({ locals }) => {
    const { runAdminForm, runAdminFeaturedAction } = locals as {
      runAdminForm: () => Promise<never>;
      runAdminFeaturedAction: () => Promise<Response>;
    };
    if (endpoint) return runAdminFeaturedAction();
    await expect(runAdminForm()).rejects.toThrow("Kit action completed");
    return new Response(null, { status: 303 });
  });
  const honoFetch = vi.fn(async () => new Response(null, { status: 418 }));
  const deps = {
    appUrl: loopback,
    admin: { env, completeForm },
    honoFetch,
    resolve,
    sessionFor: async () => ({
      status: "authenticated" as const,
      session: { ...MODERATOR, avatar: null },
      returnTo: null,
      joinResult: null,
      expiredWrite: null,
    }),
  };
  for (const query of ["", "?/unsupported"]) {
    const oversized = form(
      new URLSearchParams({ pad: "x".repeat(BODY_LIMIT_BYTES[bodyClass]) }),
      query,
    );
    const capped = await dispatchHookRequest(
      { request: oversized, url: new URL(oversized.url), route: { id: routeId }, locals: {} },
      deps,
    );
    expect(capped.status).toBe(413);
  }
  expect(resolve).toHaveBeenCalledTimes(endpoint ? 2 : 1);
  expect(completeForm).toHaveBeenCalledTimes(endpoint ? 0 : 1);
  expect(throttleStore).not.toHaveBeenCalled();
  resolve.mockClear();
  completeForm.mockClear();

  for (const request of [
    form(new URLSearchParams()),
    form(new Blob(["{}"], { type: "application/json" })),
    form(new URLSearchParams(), "?/unsupported"),
  ]) {
    const response = await dispatchHookRequest(
      { request, url: new URL(request.url), route: { id: routeId }, locals: {} },
      deps,
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("x-two-renderer")).toBe("kit");
    expect(response.headers.get("x-request-id")).toBe(requestId);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await response.text()).toContain("Admin temporarily unavailable");
  }
  expect(resolve).toHaveBeenCalledTimes(endpoint ? 3 : 1);
  expect(completeForm).toHaveBeenCalledTimes(endpoint ? 0 : 1);
  expect(throttleStore).toHaveBeenCalledTimes(3);
  expect(honoFetch).not.toHaveBeenCalled();
});
