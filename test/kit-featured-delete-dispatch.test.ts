import { expect, it, vi } from "vitest";
import { STAGING_APP_URL } from "../src/qa";
import { dispatchHookRequest } from "../src/route-ownership";
import { env as baseEnv, MODERATOR } from "./helpers/member-data";

const loopback = "http://127.0.0.1:8787";
const apex = "https://togetherweown.com";
const cutover = "https://two-web-kit-cutover-proof-101-1.fixture.workers.dev";
const path = "/admin/featured/42/delete";
const actionRoute = "/admin/[...action]";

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
  { name: "wrong Kit route id", routeId: "/[...path]" },
  { name: "encoded action segment", routePath: "/admin/featured/42/%64elete" },
  { name: "encoded ID", routePath: "/admin/featured/%34%32/delete" },
  { name: "trailing slash", routePath: path + "/" },
  { name: "Kit data request", isDataRequest: true },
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
      route: { id: test.routeId ?? actionRoute },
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
