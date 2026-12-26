import { describe, expect, it, vi, afterEach } from "vitest";
import type { AccessEntry } from "../src/access-log";
import { eventEditUrl } from "../src/admin/event-edit-url";
import type { KitLocals } from "../src/kit-session";
import { declareMemberResult, keyedMemberRead, memberQueryPermit } from "../src/member-reads";
import {
  dispatchHookRequest,
  KIT_RENDERER_HEADER,
  KIT_RENDERER_VALUE,
  ROUTE_MANIFEST,
  type HookDispatchDeps,
  type HookEventLike,
  type OwnedRoute,
} from "../src/route-ownership";
import { STAGING_APP_URL } from "../src/qa";
import { env as fixtureEnv } from "./helpers/member-data";

const APP_URL = "https://next.example.test";
const MOD_ID = "100000000000000111";
const SUBJECT = "100000000000000333";
const OUTAGE_TITLE = "We will be right back";
const ROSTER_HTML =
  '<main id="main"><form action="/admin/events/EVT1"></form><section data-testid="rsvp-roster"><table data-testid="roster-table"><tbody><tr><td>mod</td><td>going</td></tr></tbody></table></section></main>';

afterEach(() => vi.restoreAllMocks());

function editManifest(): OwnedRoute[] {
  const shipped = ROUTE_MANIFEST.find((e) => e.method === "GET" && e.path === "/admin/events/:key");
  if (!shipped) throw new Error("shipped GET /admin/events/:key manifest entry missing");
  expect(shipped.reads).toEqual({
    resource: "events",
    action: "view",
    route: "admin.events.edit",
  });
  return [shipped];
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

const eventFor = (path = "/admin/events/EVT1"): HookEventLike => {
  const request = new Request(`${APP_URL}${path}`, {
    method: "GET",
    headers: { host: "next.example.test" },
  });
  return { request, url: new URL(request.url), route: { id: "/admin/events/[key]" } };
};

const editResolve = () => async () => {
  await keyedMemberRead(async () => {
    memberQueryPermit();
    declareMemberResult([SUBJECT]);
    return "roster";
  });
  return new Response(ROSTER_HTML, {
    status: 200,
    headers: { "content-type": "text/html; charset=UTF-8" },
  });
};

const depsFor = (overrides: Partial<HookDispatchDeps> = {}): HookDispatchDeps => ({
  appUrl: APP_URL,
  featuredImageHosts: "",
  resolveUnmatched: vi.fn(async () => new Response("unmatched")),
  resolve: editResolve(),
  manifest: editManifest(),
  sessionFor: vi.fn(async () => localsFor("authenticated", MOD_ID)),
  accessSink: async () => null,
  ...overrides,
});

describe("Kit admin event-edit dispatch: privileged boundary releases and routing", () => {
  it("moderator edit form releases with private/no-store, the Kit marker and the audited roster subjects", async () => {
    const entries: AccessEntry[] = [];
    const sink = vi.fn(async (entry: AccessEntry) => {
      entries.push(entry);
      return true;
    });
    const res = await dispatchHookRequest(eventFor(), depsFor({ accessSink: async () => sink }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get(KIT_RENDERER_HEADER)).toBe(KIT_RENDERER_VALUE);
    const body = await res.text();
    expect(body).toContain('action="/admin/events/EVT1"');
    expect(body).toContain('data-testid="rsvp-roster"');
    expect(sink).toHaveBeenCalledOnce();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.subjectUserIds).toEqual([SUBJECT]);
    expect(entries[0]?.route).toBe("admin.events.edit");
  });

  it("leaves registered POSTs to the fallback when the form dispatcher is absent", async () => {
    for (const path of [
      "/admin/events/EVT1",
      "/admin/events/EVT1/publish",
      "/admin/events/EVT1/cancel",
      "/admin/events/EVT1/rsvp-pause",
      "/admin/events/EVT1/rsvp-reopen",
    ]) {
      const request = new Request(`${APP_URL}${path}`, {
        method: "POST",
        headers: { host: "next.example.test" },
      });
      const res = await dispatchHookRequest(
        { request, url: new URL(request.url), route: { id: "/admin/events/[key]" } },
        depsFor(),
      );
      expect(await res.text()).toBe("unmatched");
      expect(res.headers.get(KIT_RENDERER_HEADER)).toBeNull();
    }
  });

  it("gates unregistered event deletes before returning a miss", async () => {
    for (const method of ["DELETE", "POST"]) {
      const request = new Request(`${APP_URL}/admin/events/EVT1/delete`, {
        method,
        headers: { host: "next.example.test", origin: APP_URL, accept: "application/json" },
      });
      const res = await dispatchHookRequest(
        { request, url: new URL(request.url), route: { id: "/admin/events/[key]" } },
        depsFor({ publicEnv: fixtureEnv, notFoundPage: async () => "not found" }),
      );
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ error: "unauthenticated" });
      expect(res.headers.get(KIT_RENDERER_HEADER)).toBe(KIT_RENDERER_VALUE);
    }
  });

  it("failed audit write refuses with the sanitized 503 and no roster bytes", async () => {
    const res = await dispatchHookRequest(
      eventFor(),
      depsFor({
        accessSink: async () => async () => {
          throw new Error("audit store down");
        },
      }),
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const body = await res.text();
    expect(res.headers.get("retry-after")).toBe("60");
    expect(body).toContain(OUTAGE_TITLE);
    expect(body).not.toContain(SUBJECT);
    expect(body).not.toContain("rsvp-roster");
    expect(body).not.toContain("mod");
  });

  it("missing access sink refuses a roster-bearing read, never renders it", async () => {
    const res = await dispatchHookRequest(eventFor(), depsFor({ accessSink: async () => null }));
    expect(res.status).toBe(503);
    const body = await res.text();
    expect(res.headers.get("retry-after")).toBe("60");
    expect(body).toContain(OUTAGE_TITLE);
    expect(body).not.toContain("rsvp-roster");
  });
});

describe("legacy event edit alias dispatch", () => {
  const loopback = "http://127.0.0.1:8787";
  const apex = "https://togetherweown.com";
  const alias = "/admin/events/EVT1/edit?next=%2Felsewhere";
  const routeId = "/admin/events/[key]/edit";

  function dispatchAlias({
    appUrl = loopback,
    path = alias,
    requestPath = undefined as string | undefined,
    method = "GET",
    manifest = ROUTE_MANIFEST,
    id = routeId,
    isDataRequest = false,
    locals = localsFor("authenticated", MOD_ID),
  } = {}) {
    const request = new Request(appUrl + (requestPath ?? path), { method });
    const event = { request, url: new URL(path, appUrl), route: { id }, isDataRequest };
    const resolve = vi.fn(
      async () => new Response(null, { status: 301, headers: { location: eventEditUrl("EVT1") } }),
    );
    const accessSink = vi.fn(async () => null);
    const adminRenewalFor = vi.fn(async () => null);
    const sessionFor = vi.fn(async () => locals);
    const resolveUnmatched = vi.fn(async () => new Response("unmatched"));
    const response = dispatchHookRequest(event, {
      appUrl,
      manifest,
      publicEnv: { ...fixtureEnv, APP_URL: appUrl },
      notFoundPage: async () => "not found",
      admin: {
        env: { ...fixtureEnv, APP_URL: appUrl },
        completeForm: () => {
          throw new Error("unexpected form submission");
        },
      },
      resolve,
      resolveUnmatched,
      sessionFor,
      accessSink,
      adminRenewalFor,
    });
    return {
      response,
      request,
      resolve,
      resolveUnmatched,
      sessionFor,
      accessSink,
      adminRenewalFor,
    };
  }

  it.each(["GET", "HEAD"])("releases an admitted %s without a subject read", async (method) => {
    const result = dispatchAlias({ method });
    const response = await result.response;
    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe("/admin/events/EVT1");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.text()).toBe("");
    expect(result.sessionFor).toHaveBeenCalledOnce();
    expect(result.resolve).toHaveBeenCalledOnce();
    expect(result.adminRenewalFor).toHaveBeenCalledTimes(method === "GET" ? 1 : 0);
    expect(result.accessSink).not.toHaveBeenCalled();
    expect(result.resolveUnmatched).not.toHaveBeenCalled();
  });

  it.each([STAGING_APP_URL, apex])("releases the bookmark on %s", async (appUrl) => {
    const result = dispatchAlias({ appUrl });
    const response = await result.response;
    expect(response.status).toBe(301);
    expect(response.headers.get(KIT_RENDERER_HEADER)).toBe(KIT_RENDERER_VALUE);
    expect(result.resolve).toHaveBeenCalledOnce();
    expect(result.resolveUnmatched).not.toHaveBeenCalled();
  });

  it.each([
    [localsFor("guest"), 302],
    [localsFor("authenticated", SUBJECT), 403],
    [localsFor("unknown"), 503],
  ] as const)(
    "refuses an unadmitted viewer with %s / %i before resolving",
    async (locals, status) => {
      const result = dispatchAlias({ locals });
      const response = await result.response;
      expect(response.status).toBe(status);
      expect(response.headers.get("location")).toBe(status === 302 ? "/auth/discord" : null);
      expect(result.resolve).not.toHaveBeenCalled();
      expect(result.adminRenewalFor).not.toHaveBeenCalled();
      expect(result.resolveUnmatched).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["data request", { isDataRequest: true }],
    ["data suffix on the original request", { requestPath: "/admin/events/EVT1/edit/__data.json" }],
    ["trailing slash", { path: "/admin/events/EVT1/edit/" }],
    ["double-encoded key", { path: "/admin/events/EV%2554/edit" }],
    ["encoded slash in key", { path: "/admin/events/EV%2FT/edit" }],
    ["encoded key mismatch on original request", { requestPath: "/admin/events/EV%54/edit" }],
    ["malformed key", { path: "/admin/events/%ZZ/edit" }],
    ["POST", { method: "POST" }],
  ] as const)("checks the original request in Kit for %s", async (_label, options) => {
    const result = dispatchAlias(options);
    const response = await result.response;
    const post = result.request.method === "POST";
    expect(response.status).toBe(post ? 403 : 302);
    expect(response.headers.get("location")).toBe(post ? null : "/auth/discord");
    expect(response.headers.get(KIT_RENDERER_HEADER)).toBe(KIT_RENDERER_VALUE);
    expect(result.resolveUnmatched).not.toHaveBeenCalled();
    expect(result.sessionFor).not.toHaveBeenCalled();
    expect(result.resolve).not.toHaveBeenCalled();
  });
});
