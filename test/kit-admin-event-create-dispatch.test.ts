// Kit admin event-create dispatch: GET /admin/events/new through
// dispatchHookRequest with the shipped create-form declaration proves the new
// manifest entry routes (Kit when enabled, Hono while disabled) and the
// privileged boundary releases exactly what it should.
//
// The manifest override mirrors the shipped /admin/events/new entry with
// enabled:true: the shipped entry stays Hono-owned until the enablement
// review, and the first test derives the override from it so the pins track
// the real declaration instead of a copy.
import { describe, expect, it, vi, afterEach } from "vitest";
import type { AccessEntry } from "../src/access-log";
import type { RenderTransitionRefusal } from "../src/admin/error-pages";
import type { RenderEventEditorRefusal } from "../src/admin/event-editor-refusal";
import { fetchKitFeaturedAction } from "../src/admin/featured-actions";
import { BODY_LIMIT_BYTES } from "../src/body-limit";
import type { KitLocals } from "../src/kit-session";
import { STAGING_APP_URL } from "../src/qa";
import {
  dispatchHookRequest,
  KIT_RENDERER_HEADER,
  KIT_RENDERER_VALUE,
  ROUTE_MANIFEST,
  type HookDispatchDeps,
  type HookEventLike,
  type OwnedRoute,
} from "../src/route-ownership";
import { env as baseEnv } from "./helpers/member-data";

const APP_URL = "https://next.example.test";
const MOD_ID = "100000000000000111";

afterEach(() => vi.restoreAllMocks());

/** The override tracks the shipped declaration; only enablement differs. */
function createManifest(): OwnedRoute[] {
  const shipped = ROUTE_MANIFEST.find((e) => e.method === "GET" && e.path === "/admin/events/new");
  if (!shipped) throw new Error("shipped GET /admin/events/new manifest entry missing");
  expect(shipped.enabled).toBe(false);
  expect(shipped.reads).toEqual({
    resource: "events",
    action: "view",
    route: "admin.events.create",
  });
  return [{ ...shipped, enabled: true }];
}

const localsFor = (status: KitLocals["status"], userId?: string): KitLocals => ({
  status,
  session:
    status === "authenticated"
      ? {
          userId: userId!,
          username: "mod",
          avatar: null,
          member: true,
          moderator: userId === MOD_ID,
        }
      : null,
  returnTo: null,
  joinResult: null,
  expiredWrite: null,
});

const eventFor = (): HookEventLike => {
  const request = new Request(`${APP_URL}/admin/events/new`, {
    method: "GET",
    headers: { host: "next.example.test" },
  });
  return { request, url: new URL(request.url), route: { id: "/admin/events/new" } };
};

/** What SvelteKit's resolve() returns: the empty create-form view. */
const createResolve = () => async () =>
  new Response('<main id="main"><form action="/admin/events"></form></main>', {
    status: 200,
    headers: { "content-type": "text/html; charset=UTF-8" },
  });

const depsFor = (overrides: Partial<HookDispatchDeps> = {}): HookDispatchDeps => ({
  appUrl: APP_URL,
  featuredImageHosts: "",
  honoFetch: vi.fn(async () => new Response("hono")),
  resolve: createResolve(),
  manifest: createManifest(),
  sessionFor: vi.fn(async () => localsFor("authenticated", MOD_ID)),
  accessSink: async () => null,
  ...overrides,
});

describe("Kit admin event-create dispatch: privileged boundary releases and routing", () => {
  it("moderator create form releases with private/no-store and the Kit marker", async () => {
    const entries: AccessEntry[] = [];
    const sink = vi.fn(async (entry: AccessEntry) => {
      entries.push(entry);
      return true;
    });
    const res = await dispatchHookRequest(eventFor(), depsFor({ accessSink: async () => sink }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get(KIT_RENDERER_HEADER)).toBe(KIT_RENDERER_VALUE);
    expect(await res.text()).toContain('action="/admin/events"');
    // Fresh GET performs no store read: zero audit rows.
    expect(entries).toEqual([]);
    expect(sink).not.toHaveBeenCalled();
  });

  it("the shipped disabled entry stays Hono-served with no Kit marker", async () => {
    const honoFetch = vi.fn(async () => new Response("hono"));
    const resolve = vi.fn(async () => new Response("kit"));
    const res = await dispatchHookRequest(eventFor(), {
      ...depsFor(),
      manifest: ROUTE_MANIFEST,
      honoFetch,
      resolve,
    });
    expect(honoFetch).toHaveBeenCalledOnce();
    expect(resolve).not.toHaveBeenCalled();
    expect(await res.text()).toBe("hono");
    expect(res.headers.get(KIT_RENDERER_HEADER)).toBeNull();
  });

  it("falls back to Hono when POST /admin/events has the wrong Kit route ID", async () => {
    const request = new Request(`${STAGING_APP_URL}/admin/events`, {
      method: "POST",
    });
    const res = await dispatchHookRequest(
      { request, url: new URL(request.url), route: { id: "/admin/events/new" } },
      depsFor({
        appUrl: STAGING_APP_URL,
        admin: {
          env: { ...baseEnv, APP_URL: STAGING_APP_URL, KIT_ROUTE_ADMIN: "true" },
          completeForm: () => {
            throw new Error("Unexpected form action");
          },
        },
      }),
    );
    expect(await res.text()).toBe("hono");
    expect(res.headers.get(KIT_RENDERER_HEADER)).toBeNull();
  });

  it("GET /admin/events/create legacy alias stays Hono-owned", async () => {
    const request = new Request(`${APP_URL}/admin/events/create`, {
      method: "GET",
      headers: { host: "next.example.test" },
    });
    const res = await dispatchHookRequest(
      { request, url: new URL(request.url), route: { id: "/admin/events/new" } },
      depsFor(),
    );
    expect(await res.text()).toBe("hono");
    expect(res.headers.get(KIT_RENDERER_HEADER)).toBeNull();
  });
});

describe("Kit admin event submissions", () => {
  const loopback = "http://127.0.0.1:8787";
  const path = "/admin/events";

  it.each([
    { appUrl: loopback, flag: "true", owned: true },
    { appUrl: STAGING_APP_URL, flag: "true", owned: true },
    { appUrl: STAGING_APP_URL, flag: undefined, owned: false },
    { appUrl: STAGING_APP_URL, flag: "True", owned: false },
    { appUrl: "https://togetherweown.com", flag: "true", owned: false },
    { appUrl: "https://togetherweown.com", flag: "true", ember: "true", owned: true },
    {
      appUrl: "https://two-web-kit-cutover-proof-101-1.fixture.workers.dev",
      flag: "true",
      ember: "true",
      owned: true,
    },
    { appUrl: "https://foreign.invalid", flag: "true", ember: "true", owned: false },
  ])("applies the Admin gate on $appUrl with Admin=$flag and Ember=$ember", async (row) => {
    const request = new Request(row.appUrl + path, {
      method: "POST",
      headers: { origin: row.appUrl },
    });
    const hono = new Response(null, { status: 418 });
    const honoFetch = vi.fn(async () => hono);
    const sessionFor = vi.fn(async () => localsFor("authenticated", "100000000000000222"));
    const response = await dispatchHookRequest(
      { request, url: new URL(request.url), route: { id: path } },
      depsFor({
        appUrl: row.appUrl,
        kitRouteEmberPages: row.ember,
        admin: {
          env: { ...baseEnv, APP_URL: row.appUrl, KIT_ROUTE_ADMIN: row.flag },
          completeForm: () => {
            throw new Error("A non-moderator reached the form");
          },
        },
        honoFetch,
        sessionFor,
      }),
    );
    if (row.owned) {
      expect(response.status).toBe(403);
      expect(response.headers.get(KIT_RENDERER_HEADER)).toBe(KIT_RENDERER_VALUE);
      expect(honoFetch).not.toHaveBeenCalled();
      expect(sessionFor).toHaveBeenCalledOnce();
    } else {
      expect(response).toBe(hono);
      expect(honoFetch).toHaveBeenCalledExactlyOnceWith(request);
      expect(sessionFor).not.toHaveBeenCalled();
    }
  });

  it.each([
    { path, id: path, binding: "action", cap: BODY_LIMIT_BYTES.form },
    {
      path: `${path}/seed-calendar-01`,
      id: "/admin/events/[key]",
      binding: "action",
      cap: BODY_LIMIT_BYTES.form,
    },
    {
      path: `${path}/seed-calendar-01/publish`,
      id: "/admin/events/[key]/publish",
      binding: "endpoint",
      cap: BODY_LIMIT_BYTES.action,
    },
    {
      path: `${path}/seed-calendar-01/cancel`,
      id: "/admin/events/[key]/cancel",
      binding: "endpoint",
      cap: BODY_LIMIT_BYTES.action,
    },
    {
      path: `${path}/seed-calendar-01/duplicate`,
      id: "/admin/events/[key]/duplicate",
      binding: "endpoint",
      cap: BODY_LIMIT_BYTES.action,
    },
    {
      path: "/admin/featured/12/unpublish",
      id: "/admin/featured/[id]/unpublish",
      binding: "endpoint",
      cap: BODY_LIMIT_BYTES.action,
    },
    {
      path: `${path}/create`,
      id: "/admin/events/create",
      binding: "direct",
      cap: BODY_LIMIT_BYTES.form,
    },
  ])("serves $path outside the Hono router", async ({ path, id, binding, cap }) => {
    const actionCalls = binding === "action" ? 1 : 0;
    const unpublish = id === "/admin/featured/[id]/unpublish";
    const throttleStore = vi.fn(async () => null);
    const env = {
      ...baseEnv,
      APP_URL: loopback,
      KIT_ROUTE_ADMIN: "true",
      THROTTLE_STORE: throttleStore,
    };
    const requestId = "0123456789abcdef";
    const form = (body: BodyInit, query = "") =>
      new Request(loopback + path + query, {
        method: "POST",
        headers: { origin: loopback, accept: "text/html", "cf-ray": requestId },
        body,
      });
    if (!unpublish) {
      const unrelated = await fetchKitFeaturedAction(
        form(new URLSearchParams()),
        env,
        { id: MOD_ID, username: "mod" },
        requestId,
      );
      expect(unrelated.status).toBe(404);
    }

    const completeForm = vi.fn(() => {
      throw new Error("Kit action completed");
    });
    const resolve = vi.fn<HookDispatchDeps["resolve"]>(async ({ locals }) => {
      const { runAdminForm, runAdminEventEditorAction, runAdminCancel, runAdminFeaturedUnpublish } =
        locals as {
          runAdminForm: () => Promise<never>;
          runAdminEventEditorAction: (renderRefusal: RenderEventEditorRefusal) => Promise<Response>;
          runAdminCancel: (renderRefusal: RenderTransitionRefusal) => Promise<Response>;
          runAdminFeaturedUnpublish: () => Promise<Response>;
        };
      if (unpublish) return runAdminFeaturedUnpublish();
      if (binding === "endpoint") {
        const run = id.endsWith("/cancel") ? runAdminCancel : runAdminEventEditorAction;
        return run(async () => {
          throw new Error("An oversized or unavailable submission reached transition validation");
        });
      }
      await expect(runAdminForm()).rejects.toThrow("Kit action completed");
      return new Response(null, { status: 303 });
    });
    const honoFetch = vi.fn(async () => new Response(null, { status: 418 }));
    const deps = depsFor({ appUrl: loopback, admin: { env, completeForm }, honoFetch, resolve });
    const submit = (request: Request) =>
      dispatchHookRequest({ request, url: new URL(request.url), route: { id } }, deps);

    for (const query of ["", "?/unsupported"]) {
      const oversized = form(new URLSearchParams({ pad: "x".repeat(cap) }), query);
      expect((await submit(oversized)).status).toBe(413);
    }
    expect(throttleStore).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenCalledTimes(binding === "endpoint" ? 2 : actionCalls);
    expect(completeForm).toHaveBeenCalledTimes(actionCalls);
    resolve.mockClear();
    completeForm.mockClear();

    for (const request of [
      form(new URLSearchParams()),
      form(new Blob(["{}"], { type: "application/json" })),
      form(new URLSearchParams(), "?/unsupported"),
    ]) {
      const response = await submit(request);
      expect(response.status).toBe(503);
      expect(response.headers.get(KIT_RENDERER_HEADER)).toBe(KIT_RENDERER_VALUE);
      expect(response.headers.get("x-request-id")).toBe(requestId);
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(await response.text()).toContain("Admin temporarily unavailable");
    }
    expect(resolve).toHaveBeenCalledTimes(binding === "endpoint" ? 3 : actionCalls);
    expect(completeForm).toHaveBeenCalledTimes(actionCalls);
    expect(throttleStore).toHaveBeenCalledTimes(3);
    expect(honoFetch).not.toHaveBeenCalled();
  });
});
