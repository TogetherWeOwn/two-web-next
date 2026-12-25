import { afterEach, expect, it, vi } from "vitest";
import { operatorFallback } from "../src/admin/kit-operator-fallback";
import hono from "../src/index";
import { STAGING_APP_URL } from "../src/qa";
import { createMemorySessionStore } from "../src/sessions";
import { cookieFor, env, MODERATOR } from "./helpers/member-data";
import site from "./helpers/site-app";

afterEach(() => vi.restoreAllMocks());

const origin = STAGING_APP_URL;
const staging = {
  ...env,
  APP_URL: origin,
  QUEUE_RECONCILE_PREVIEW_ENABLED: "true",
  QUEUE_RECONCILE_OPERATOR_ID: MODERATOR.userId,
};

it.each([
  [
    "GET",
    "/%61dmin/queue/failed/%31/pr%65view",
    "KIT_ROUTE_ADMIN_QUEUE_PREVIEW",
    "preview_disabled",
  ],
  [
    "POST",
    "/admin/queue/failed/1/%72edispatch",
    "KIT_ROUTE_ADMIN_QUEUE_REDISPATCH",
    "redispatch_disabled",
  ],
  [
    "GET",
    "/admin/queue/source-evid%65nce/%31",
    "KIT_ROUTE_ADMIN_SOURCE_EVIDENCE",
    "evidence_disabled",
  ],
  ["GET", "/admin/queue/nope", "KIT_ROUTE_ADMIN_QUEUE_PREVIEW", "preview_disabled"],
  [
    "POST",
    "/admin/queue/extra/redi%73patch",
    "KIT_ROUTE_ADMIN_QUEUE_REDISPATCH",
    "redispatch_disabled",
  ],
  ["GET", "/admin/queue/failed/1/redispatch/", "KIT_ROUTE_ADMIN_QUEUE_PREVIEW", "preview_disabled"],
] as const)(
  "keeps %s %s disabled before reading a session and rolls back independently",
  async (method, path, flag, error) => {
    const fallback = vi.spyOn(hono, "fetch");
    const sessions = createMemorySessionStore();
    const cookie = await cookieFor(sessions, MODERATOR);
    const get = vi.spyOn(sessions, "get");
    for (const setting of [undefined, "false", "true"]) {
      fallback.mockClear();
      const response = await site.request(
        path,
        { method, headers: { cookie, origin } },
        {
          ...staging,
          SESSION_STORE: sessions,
          QUEUE_RECONCILE_PREVIEW_ENABLED: "false",
          [flag]: setting,
        },
      );
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ error });
      expect(response.headers.has("set-cookie")).toBe(false);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(fallback).toHaveBeenCalledTimes(setting === "false" ? 1 : 0);
    }
    expect(get).not.toHaveBeenCalled();
  },
);

it("checks origin and method before the moderator, and the moderator before redispatch", async () => {
  const fallback = vi.spyOn(hono, "fetch");
  const preview = "/admin/queue/failed/%31/pr%65view";
  const replay = "/admin/queue/failed/1/%72edispatch";
  for (const [path, method, allow] of [
    [preview, "HEAD", "GET"],
    [replay, "GET", "POST"],
  ] as const) {
    const response = await site.request(path, { method, headers: { origin } }, staging);
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe(allow);
    if (method === "HEAD") expect(await response.text()).toBe("");
  }
  const guest = await site.request(preview, { headers: { origin } }, staging);
  expect(guest.status).toBe(302);
  expect(guest.headers.get("location")).toBe("/auth/discord");
  expect(guest.headers.get("set-cookie")).toContain(encodeURIComponent(preview));
  const send = (origin: string) =>
    site.request(
      replay,
      { method: "POST", headers: { origin, accept: "application/json" }, body: "x".repeat(4097) },
      staging,
    );
  expect((await send("https://other.invalid")).status).toBe(403);
  expect((await send(origin)).status).toBe(401);
  expect(fallback).not.toHaveBeenCalled();
});

it("keeps bearer routes independent from the moderator cookie", async () => {
  const sessions = createMemorySessionStore();
  const cookie = await cookieFor(sessions, MODERATOR);
  const get = vi.spyOn(sessions, "get");
  const fallback = vi.spyOn(hono, "fetch");
  const bindings = {
    ...staging,
    SESSION_STORE: sessions,
    OPS_CONTROL_TOKEN: "x".repeat(32),
    SOURCE_EVIDENCE_VERIFIER_ENABLED: "true",
  };
  const ops = await site.request("/admin/ops-o%76errides", { headers: { cookie } }, bindings);
  expect(ops.status).toBe(401);
  expect(ops.headers.get("www-authenticate")).toBe("Bearer");
  expect(ops.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
  const head = await site.request(
    "/%61dmin/ops-overrides",
    { method: "HEAD", headers: { cookie } },
    bindings,
  );
  expect(head.status).toBe(ops.status);
  expect(head.headers.get("www-authenticate")).toBe("Bearer");
  expect(head.headers.has("set-cookie")).toBe(false);
  expect(await head.text()).toBe("");
  for (const [id, status] of [
    ["%31", 403],
    ["%2531", 422],
    ["1%2F2", 422],
  ] as const) {
    const response = await site.request(
      "/admin/queue/source-evidence/" + id,
      { headers: { cookie } },
      bindings,
    );
    expect(response.status).toBe(status);
    expect(response.headers.has("set-cookie")).toBe(false);
  }
  expect(get).not.toHaveBeenCalled();
  expect(fallback).not.toHaveBeenCalled();
});

it.each([
  ["/admin/queue/source-evidence/42/__data.json", "GET"],
  ["/admin/queue/failed/1/pr%65view", "GET"],
  ["/admin/queue/failed/1/redispatch", "POST"],
] as const)("returns a bodyless HEAD refusal before the adapter for %s", async (path, allow) => {
  const request = new Request(new URL(path, origin), { method: "HEAD", headers: { origin } });
  const route = operatorFallback(request, staging, decodeURI(path), "0123456789abcdef-IAD");
  const response = await route?.respond();
  expect(response?.status).toBe(405);
  expect(response?.headers.get("allow")).toBe(allow);
  expect(response?.headers.get("cache-control")).toBe("private, no-store");
  expect(response?.body).toBeNull();
});
