import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccessEntry } from "../src/access-log";
import type { KitLocals } from "../src/kit-session";
import { __resetAlertRateLimitForTests } from "../src/alerts";
import { declareMemberResult, keyedMemberRead, memberQueryPermit } from "../src/member-reads";
import {
  decideRoute,
  dispatchHookRequest,
  type HookDispatchDeps,
  type HookEventLike,
  KIT_RENDERER_HEADER,
  KIT_RENDERER_VALUE,
  type OwnedRoute,
  ROUTE_MANIFEST,
} from "../src/route-ownership";

const APP_URL = "https://next.example.test";
const VIEWER = "100000000000000101";
const SUBJECT = "100000000000000102";
const REFUSAL = "Member data is temporarily unavailable.";
const MEMBER_READS = { resource: "profile", action: "view" as const, route: "profile" };
const MEMBER_MANIFEST: OwnedRoute[] = [
  { method: "GET", path: "/members/:id", enabled: true, reads: MEMBER_READS },
];
const PUBLIC_MANIFEST: OwnedRoute[] = [
  { method: "GET", path: "/events/past", enabled: true, reads: "public" },
];

afterEach(() => vi.restoreAllMocks());

const readOwners = <T>(owners: string[], value: T) =>
  keyedMemberRead(async () => {
    memberQueryPermit();
    declareMemberResult(owners);
    return value;
  });

const eventFor = (path: string, method = "GET"): HookEventLike => {
  const request = new Request(new URL(path, APP_URL).href, {
    method,
    headers: { host: "next.example.test" },
  });
  const url = new URL(request.url);
  const isDataRequest = url.pathname.endsWith("/__data.json");
  if (isDataRequest) url.pathname = url.pathname.slice(0, -"/__data.json".length);
  return { request, url, isDataRequest, route: { id: "/members/[id]" } };
};

const authenticated = (userId: string): KitLocals => ({
  status: "authenticated",
  session: { userId, username: "Rick", avatar: null, member: true, moderator: false },
  returnTo: null,
  joinResult: null,
  expiredWrite: null,
});

const guest = (): KitLocals => ({
  status: "guest",
  session: null,
  returnTo: null,
  joinResult: null,
  expiredWrite: null,
});

const recording = () => {
  const entries: AccessEntry[] = [];
  const sink = vi.fn(async (entry: AccessEntry) => {
    entries.push(entry);
    return true;
  });
  return { entries, sink };
};

const depsFor = (overrides: Partial<HookDispatchDeps> = {}): HookDispatchDeps => ({
  appUrl: APP_URL,
  featuredImageHosts: "",
  resolveUnmatched: vi.fn(async () => new Response("unmatched")),
  resolve: vi.fn(async () => new Response("kit")),
  manifest: MEMBER_MANIFEST,
  sessionFor: vi.fn(async () => authenticated(VIEWER)),
  accessSink: async () => null,
  ...overrides,
});

const expectSanitizedRefusal = async (res: Response, outage = false) => {
  expect(res.status).toBe(503);
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  expect(res.headers.get(KIT_RENDERER_HEADER)).toBe(KIT_RENDERER_VALUE);
  const body = await res.text();
  expect(res.headers.get("retry-after")).toBe(outage ? "60" : null);
  if (outage) expect(body).toContain("We will be right back");
  else expect(body).toBe(REFUSAL);
  expect(body).not.toContain(SUBJECT);
  expect(body).not.toContain(VIEWER);
};

describe("dispatchHookRequest member reads (Kit branch)", () => {
  it("releases a buffered member page and audits the authenticated viewer", async () => {
    const { entries, sink } = recording();
    const deps = depsFor({
      accessSink: async () => sink,
      resolve: vi.fn(async () => {
        const html = await readOwners([SUBJECT], "<h1>profile</h1>");
        return new Response(html, {
          headers: { "content-type": "text/html", "cache-control": "public, max-age=300" },
        });
      }),
    });
    const res = await dispatchHookRequest(eventFor(`/members/${SUBJECT}`), deps);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<h1>profile</h1>");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get(KIT_RENDERER_HEADER)).toBe(KIT_RENDERER_VALUE);
    expect(entries).toEqual([
      {
        viewerDiscordId: VIEWER,
        viewerUserId: VIEWER,
        resource: "profile",
        action: "view",
        route: "profile",
        subjectUserIds: [SUBJECT],
      },
    ]);
  });

  it("adds the probe only to successful moderator admin documents", async () => {
    const { sink } = recording();
    const probeCookie =
      "__Host-two_session_status=signed-probe; Path=/; Secure; HttpOnly; SameSite=Lax";
    const manifest: OwnedRoute[] = [
      {
        method: "GET",
        path: "/admin",
        enabled: true,
        reads: { resource: "dashboard", action: "view", route: "admin.dashboard" },
      },
    ];
    const adminEvent = (): HookEventLike => {
      const request = new Request(`${APP_URL}/admin`, { headers: { host: "next.example.test" } });
      return { request, url: new URL(request.url), route: { id: "/admin" } };
    };
    const moderator: KitLocals = {
      ...authenticated(VIEWER),
      session: { userId: VIEWER, username: "Rick", avatar: null, member: true, moderator: true },
    };
    const authStatusCookieFor = vi.fn(async () => probeCookie);
    const deps = depsFor({
      manifest,
      sessionFor: vi.fn(async () => moderator),
      authStatusCookieFor,
      accessSink: async () => sink,
      resolve: vi.fn(
        async () =>
          new Response(await readOwners([VIEWER], "<h1>admin</h1>"), {
            headers: { "content-type": "text/html" },
          }),
      ),
    });
    const res = await dispatchHookRequest(adminEvent(), deps);
    expect(res.headers.getSetCookie()).toContain(probeCookie);
    expect(authStatusCookieFor).toHaveBeenCalledTimes(1);

    const nonModeratorProbe = vi.fn(async () => probeCookie);
    const nonModerator = await dispatchHookRequest(
      adminEvent(),
      depsFor({
        manifest,
        sessionFor: vi.fn(async () => authenticated(VIEWER)),
        authStatusCookieFor: nonModeratorProbe,
        accessSink: async () => sink,
        resolve: vi.fn(
          async () =>
            new Response(await readOwners([VIEWER], "<h1>admin</h1>"), {
              headers: { "content-type": "text/html" },
            }),
        ),
      }),
    );
    expect(nonModerator.headers.getSetCookie()).toEqual([]);
    expect(nonModeratorProbe).not.toHaveBeenCalled();
  });

  it.each([
    { label: "non-200 HTML", status: 302, contentType: "text/html" },
    { label: "200 JSON data", status: 200, contentType: "application/json" },
  ])("does not add a probe to $label admin responses", async ({ status, contentType }) => {
    const probeCookie =
      "__Host-two_session_status=signed-probe; Path=/; Secure; HttpOnly; SameSite=Lax";
    const authStatusCookieFor = vi.fn(async () => probeCookie);
    const deps = depsFor({
      manifest: [
        {
          method: "GET",
          path: "/admin",
          enabled: true,
          reads: "public",
        },
      ],
      authStatusCookieFor,
      resolve: vi.fn(
        async () =>
          new Response("admin response", { status, headers: { "content-type": contentType } }),
      ),
    });

    const request = new Request(`${APP_URL}/admin`, { headers: { host: "next.example.test" } });
    const admin = {
      request,
      url: new URL(request.url),
      route: { id: "/admin" },
      locals: {
        ...authenticated(VIEWER),
        session: { userId: VIEWER, username: "Rick", avatar: null, member: true, moderator: true },
      },
    };
    const res = await dispatchHookRequest(admin, deps);

    expect(res.status).toBe(status);
    expect(res.headers.get("content-type")).toContain(contentType);
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(authStatusCookieFor).not.toHaveBeenCalled();
  });

  it("keeps an authorized admin response when the probe rejects", async () => {
    const body = "<h1>admin</h1>";
    const authStatusCookieFor = vi.fn(async () => {
      throw new Error("probe unavailable");
    });
    const deps = depsFor({
      manifest: [{ method: "GET", path: "/admin", enabled: true, reads: "public" }],
      authStatusCookieFor,
      resolve: vi.fn(async () => new Response(body, { headers: { "content-type": "text/html" } })),
    });
    const request = new Request(`${APP_URL}/admin`, { headers: { host: "next.example.test" } });
    const res = await dispatchHookRequest(
      {
        request,
        url: new URL(request.url),
        route: { id: "/admin" },
        locals: {
          ...authenticated(VIEWER),
          session: {
            userId: VIEWER,
            username: "Rick",
            avatar: null,
            member: true,
            moderator: true,
          },
        },
      },
      deps,
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe(body);
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(authStatusCookieFor).toHaveBeenCalledTimes(1);
  });

  it("an anonymous viewer is refused with a sanitized Kit-marked 503", async () => {
    const { sink } = recording();
    const deps = depsFor({
      accessSink: async () => sink,
      sessionFor: vi.fn(async () => guest()),
      resolve: vi.fn(async () => new Response(await readOwners([SUBJECT], "<p>x</p>"))),
    });
    await expectSanitizedRefusal(await dispatchHookRequest(eventFor(`/members/${SUBJECT}`), deps));
    expect(sink).not.toHaveBeenCalled();
  });

  it("a failed session bridge leaves the viewer unknown and refuses member contents", async () => {
    const { sink } = recording();
    const deps = depsFor({
      accessSink: async () => sink,
      sessionFor: vi.fn(async () => {
        throw new Error("store unreachable");
      }),
      resolve: vi.fn(async () => new Response(await readOwners([SUBJECT], "<p>x</p>"))),
    });
    await expectSanitizedRefusal(await dispatchHookRequest(eventFor(`/members/${SUBJECT}`), deps));
    expect(sink).not.toHaveBeenCalled();
  });

  it("a member route with no access sink fails closed", async () => {
    const deps = depsFor({
      accessSink: undefined,
      resolve: vi.fn(async () => new Response(await readOwners([SUBJECT], "<p>x</p>"))),
    });
    await expectSanitizedRefusal(
      await dispatchHookRequest(eventFor(`/members/${SUBJECT}`), deps),
      true,
    );
  });

  it.each<[string, () => Promise<string>, HookDispatchDeps["accessSink"]]>([
    ["the audit write fails", async () => readOwners([SUBJECT], "<p>x</p>"), async () => null],
    [
      "the page read hits an unreachable database",
      async () => {
        throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      },
      async () => async () => true,
    ],
  ])("answers a retryable 503 in the asked format when %s", async (_, read, accessSink) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const answer = (accept: string) => {
      const event = eventFor(`/members/${SUBJECT}`);
      event.request.headers.set("accept", accept);
      return dispatchHookRequest(
        event,
        depsFor({ accessSink, resolve: async () => new Response(await read()) }),
      );
    };
    await expectSanitizedRefusal(await answer("text/html"), true);
    const json = await answer("application/json");
    expect([json.status, json.headers.get("retry-after")]).toEqual([503, "60"]);
    expect(json.headers.get("cache-control")).toBe("private, no-store");
    expect(json.headers.get("content-type")).toContain("application/json");
  });

  it("an enabled route that declares no read class fails closed", async () => {
    const { sink } = recording();
    const deps = depsFor({
      accessSink: async () => sink,
      manifest: [{ method: "GET", path: "/members/:id", enabled: true }],
      resolve: vi.fn(async () => new Response(await readOwners([SUBJECT], "<p>x</p>"))),
    });
    await expectSanitizedRefusal(await dispatchHookRequest(eventFor(`/members/${SUBJECT}`), deps));
    expect(sink).not.toHaveBeenCalled();
  });

  it("a HEAD request is audited and answered without a body", async () => {
    const { entries, sink } = recording();
    const deps = depsFor({
      accessSink: async () => sink,
      resolve: vi.fn(async () => {
        await readOwners([SUBJECT], "<p>x</p>");
        return new Response(null, { headers: { "content-type": "text/html" } });
      }),
    });
    const res = await dispatchHookRequest(eventFor(`/members/${SUBJECT}`, "HEAD"), deps);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
    expect(entries.map((entry) => entry.subjectUserIds)).toEqual([[SUBJECT]]);
  });

  it("a data request never reaches the page", async () => {
    const { entries, sink } = recording();
    const deps = depsFor({ accessSink: async () => sink, resolve: vi.fn() });
    const res = await dispatchHookRequest(
      eventFor(`/members/${SUBJECT}/__data.json?x-sveltekit-invalidated=011`),
      deps,
    );
    expect(await res.text()).toBe("unmatched");
    expect(deps.resolve).not.toHaveBeenCalled();
    expect(entries).toEqual([]);
  });

  it("a refused request leaves no state for the next sequential request", async () => {
    const { entries, sink } = recording();
    const refused = depsFor({
      accessSink: async () => sink,
      sessionFor: vi.fn(async () => guest()),
      resolve: vi.fn(async () => new Response(await readOwners([SUBJECT], "<p>x</p>"))),
    });
    await expectSanitizedRefusal(
      await dispatchHookRequest(eventFor(`/members/${SUBJECT}`), refused),
    );
    const clean = depsFor({
      accessSink: async () => sink,
      resolve: vi.fn(async () => new Response(await readOwners([SUBJECT], "<p>clean</p>"))),
    });
    const res = await dispatchHookRequest(eventFor(`/members/${SUBJECT}`), clean);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<p>clean</p>");
    expect(entries.map((entry) => entry.subjectUserIds)).toEqual([[SUBJECT]]);
  });

  it("a public Kit route passes its response through untouched, with no audit", async () => {
    const { sink } = recording();
    const streamed = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("streamed"));
          controller.close();
        },
      }),
    );
    const deps = depsFor({
      manifest: PUBLIC_MANIFEST,
      accessSink: async () => sink,
      resolve: vi.fn(async () => streamed),
    });
    const res = await dispatchHookRequest(eventFor("/events/past"), deps);
    expect(res).toBe(streamed);
    expect(sink).not.toHaveBeenCalled();
    expect(await res.text()).toBe("streamed");
  });
});

describe("dispatchHookRequest event detail throttle (Kit branch)", () => {
  const DETAIL_MANIFEST: OwnedRoute[] = [
    {
      method: "GET",
      path: "/e/:key",
      enabled: true,
      reads: { resource: "member", action: "list", route: "events.page" },
    },
  ];
  const detailEventFor = (path: string): HookEventLike => ({
    ...eventFor(path),
    route: { id: "/e/[key]" },
  });

  it("wraps the member-read render with the detail throttle and still audits", async () => {
    const { entries, sink } = recording();
    const resolve = vi.fn(async () => {
      const html = await readOwners([SUBJECT], "<h1>event</h1>");
      return new Response(html, { headers: { "content-type": "text/html" } });
    });
    const eventDetail = vi.fn(async (_req: Request, render: () => Promise<Response>) => render());
    const deps = depsFor({
      manifest: DETAIL_MANIFEST,
      accessSink: async () => sink,
      resolve,
      eventDetail,
    });
    const event = detailEventFor("/e/abc123");
    const res = await dispatchHookRequest(event, deps);
    expect(eventDetail).toHaveBeenCalledTimes(1);
    expect(deps.sessionFor).toHaveBeenCalledTimes(1);
    expect(eventDetail.mock.calls[0]![0]).toBe(event.request);
    expect(typeof eventDetail.mock.calls[0]![1]).toBe("function");
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<h1>event</h1>");
    expect(res.headers.get(KIT_RENDERER_HEADER)).toBe(KIT_RENDERER_VALUE);
    expect(entries).toEqual([
      {
        viewerDiscordId: VIEWER,
        viewerUserId: VIEWER,
        resource: "member",
        action: "list",
        route: "events.page",
        subjectUserIds: [SUBJECT],
      },
    ]);
  });

  it("a limited throttle answers 429 without resolving or auditing", async () => {
    const { sink } = recording();
    const resolve = vi.fn(async () => new Response("kit"));
    const sessionFor = vi.fn(async () => authenticated(VIEWER));
    const eventDetail = vi.fn(
      async () =>
        new Response("slow down", {
          status: 429,
          headers: { "cache-control": "no-store, private" },
        }),
    );
    const deps = depsFor({
      manifest: DETAIL_MANIFEST,
      accessSink: async () => sink,
      resolve,
      sessionFor,
      eventDetail,
    });
    const res = await dispatchHookRequest(detailEventFor("/e/abc123"), deps);
    expect(eventDetail).toHaveBeenCalledTimes(1);
    expect(sessionFor).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    expect(sink).not.toHaveBeenCalled();
    expect(res.status).toBe(429);
    expect(res.headers.get("cache-control")).toBe("no-store, private");
    expect(res.headers.get(KIT_RENDERER_HEADER)).toBe(KIT_RENDERER_VALUE);
    expect(await res.text()).toBe("slow down");
  });

  it("other member routes skip the detail wrapper", async () => {
    const { entries, sink } = recording();
    const eventDetail = vi.fn(async (_req: Request, render: () => Promise<Response>) => render());
    const deps = depsFor({
      accessSink: async () => sink,
      eventDetail,
      resolve: vi.fn(async () => {
        const html = await readOwners([SUBJECT], "<h1>profile</h1>");
        return new Response(html, { headers: { "content-type": "text/html" } });
      }),
    });
    const res = await dispatchHookRequest(eventFor(`/members/${SUBJECT}`), deps);
    expect(eventDetail).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<h1>profile</h1>");
    expect(entries.map((entry) => entry.subjectUserIds)).toEqual([[SUBJECT]]);
  });

  it("renders directly in the boundary when the wrapper is absent", async () => {
    const { entries, sink } = recording();
    const deps = depsFor({
      manifest: DETAIL_MANIFEST,
      accessSink: async () => sink,
      resolve: vi.fn(async () => {
        const html = await readOwners([SUBJECT], "<h1>event</h1>");
        return new Response(html, { headers: { "content-type": "text/html" } });
      }),
    });
    const res = await dispatchHookRequest(detailEventFor("/e/abc123"), deps);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<h1>event</h1>");
    expect(entries.map((entry) => entry.subjectUserIds)).toEqual([[SUBJECT]]);
  });
});

describe("decideRoute", () => {
  it("returns the enabled entry, and HEAD follows the GET declaration", () => {
    const head = new Request(new URL("/members/1", APP_URL), { method: "HEAD" });
    expect(decideRoute(head, MEMBER_MANIFEST)?.reads).toEqual(MEMBER_READS);
  });

  it("POST to a member path is not a member read route", () => {
    const post = new Request(new URL("/members/1", APP_URL), { method: "POST" });
    expect(decideRoute(post, MEMBER_MANIFEST)).toBeUndefined();
  });

  it("limits the default home cutover to GET and HEAD and restores Hono on rollback", () => {
    const home = ROUTE_MANIFEST.find((entry) => entry.method === "GET" && entry.path === "/")!;
    const get = new Request(new URL("/", APP_URL));
    const head = new Request(new URL("/", APP_URL), { method: "HEAD" });
    const post = new Request(new URL("/", APP_URL), { method: "POST" });

    expect(decideRoute(get)).toBe(home);
    expect(decideRoute(head)).toBe(home);
    expect(home.reads).toEqual({ resource: "member", action: "list", route: "home" });
    expect(decideRoute(post)).toBeUndefined();
    expect(decideRoute(get, [{ ...home, enabled: false }])).toBeUndefined();
    expect(decideRoute(head, [{ ...home, enabled: false }])).toBeUndefined();
  });

  it("pins the reads each page declares", () => {
    const get = new Request(new URL("/events/past", APP_URL));
    expect(ROUTE_MANIFEST).toEqual([
      {
        method: "GET",
        path: "/",
        enabled: true,
        reads: { resource: "member", action: "list", route: "home" },
      },
      { method: "GET", path: "/events/past", enabled: true, reads: "public" },
      { method: "GET", path: "/events", enabled: true, reads: "public" },
      { method: "GET", path: "/about", enabled: true, reads: "public" },
      { method: "GET", path: "/privacy", enabled: true, reads: "public" },
      { method: "GET", path: "/rules", enabled: true, reads: "public" },
      { method: "GET", path: "/terms", enabled: true, reads: "public" },
      { method: "GET", path: "/faq", enabled: true, reads: "public" },
      { method: "GET", path: "/join", enabled: true, reads: "public" },
      {
        method: "GET",
        path: "/admin",
        enabled: true,
        reads: { resource: "dashboard", action: "view", route: "admin.dashboard" },
      },
      {
        method: "GET",
        path: "/admin/featured",
        enabled: true,
        reads: { resource: "featured_contents", action: "list", route: "admin.featured.index" },
      },
      {
        method: "GET",
        path: "/admin/featured/new",
        enabled: true,
        reads: { resource: "featured_contents", action: "view", route: "admin.featured.create" },
      },
      {
        method: "GET",
        path: "/admin/featured/:id",
        enabled: true,
        reads: { resource: "featured_contents", action: "view", route: "admin.featured.edit" },
      },
      {
        method: "GET",
        path: "/admin/activity-log",
        enabled: true,
        reads: { resource: "activity_log", action: "list", route: "admin.activity-log.index" },
      },
      {
        method: "GET",
        path: "/admin/events",
        enabled: true,
        reads: { resource: "events", action: "list", route: "admin.events.index" },
      },
      {
        method: "GET",
        path: "/admin/events/new",
        enabled: true,
        reads: { resource: "events", action: "view", route: "admin.events.create" },
      },
      {
        method: "GET",
        path: "/admin/events/create",
        enabled: true,
        reads: { resource: "events", action: "view", route: "admin.events.legacy-create" },
      },
      {
        method: "GET",
        path: "/admin/events/:key",
        enabled: true,
        reads: { resource: "events", action: "view", route: "admin.events.edit" },
      },
      {
        method: "GET",
        path: "/admin/events/:key/edit",
        enabled: true,
        reads: { resource: "events", action: "view", route: "admin.events.legacy-edit" },
      },
      {
        method: "GET",
        path: "/admin/join-attempts",
        enabled: true,
        reads: { resource: "join_attempts", action: "list", route: "admin.join-attempts.index" },
      },
      {
        method: "GET",
        path: "/admin/join-attempts/:id",
        enabled: true,
        reads: { resource: "join_attempts", action: "view", route: "admin.join-attempts.show" },
      },
      { method: "GET", path: "/auth/recover", enabled: true, reads: "public" },
      {
        method: "GET",
        path: "/profile",
        enabled: true,
        reads: { resource: "profile", action: "view", route: "profile" },
      },
      {
        method: "GET",
        path: "/members",
        enabled: true,
        reads: { resource: "member-directory", action: "list", route: "members.directory" },
      },
      {
        method: "GET",
        path: "/members/:user",
        enabled: true,
        reads: { resource: "profile", action: "view", route: "profiles.show" },
      },
      { method: "GET", path: "/hotzones", enabled: true, reads: "public" },
      { method: "GET", path: "/hotzones/joins", enabled: true, reads: "public" },
      { method: "GET", path: "/hotzones/voice", enabled: true, reads: "public" },
      { method: "GET", path: "/hotzones/games", enabled: true, reads: "public" },
      { method: "GET", path: "/hotzones/:signal", enabled: true, reads: "public" },
      {
        method: "GET",
        path: "/leaderboards/members",
        enabled: true,
        reads: { resource: "leaderboard", action: "list", route: "leaderboards.members" },
      },
      {
        method: "GET",
        path: "/e/:key",
        enabled: true,
        reads: { resource: "member", action: "list", route: "events.page" },
      },
    ]);
    const archive = ROUTE_MANIFEST.find((entry) => entry.path === "/events/past");
    expect(decideRoute(get, ROUTE_MANIFEST)).toBe(archive);
    expect(decideRoute(get, [{ ...archive!, enabled: false }])).toBeUndefined();
    for (const path of ["/join", "/auth/recover"]) {
      const url = new URL(path, APP_URL);
      const entry = ROUTE_MANIFEST.find((route) => route.method === "GET" && route.path === path);
      expect(entry).toMatchObject({ enabled: true, reads: "public" });
      expect(decideRoute(new Request(url))).toBe(entry);
      expect(decideRoute(new Request(url, { method: "HEAD" }))).toBe(entry);
      expect(decideRoute(new Request(url, { method: "POST" }))).toBeUndefined();
    }
    for (const path of ["/join/discord", "/join/callback"]) {
      expect(decideRoute(new Request(new URL(path, APP_URL)))).toBeUndefined();
    }
    const attemptsList = ROUTE_MANIFEST.find((entry) => entry.path === "/admin/join-attempts");
    const attemptsDetail = ROUTE_MANIFEST.find(
      (entry) => entry.path === "/admin/join-attempts/:id",
    );
    expect(decideRoute(new Request(new URL("/admin/join-attempts", APP_URL)), ROUTE_MANIFEST)).toBe(
      attemptsList,
    );
    expect(
      decideRoute(new Request(new URL("/admin/join-attempts/7", APP_URL)), ROUTE_MANIFEST),
    ).toBe(attemptsDetail);
    expect(
      decideRoute(new Request(new URL("/admin/join-attempts", APP_URL)), [
        { ...attemptsList!, enabled: false },
      ]),
    ).toBeUndefined();
    expect(
      decideRoute(new Request(new URL("/admin/join-attempts/7", APP_URL)), [
        { ...attemptsDetail!, enabled: false },
      ]),
    ).toBeUndefined();
  });
});

describe("Kit home flash release", () => {
  it("does not release the home flash deletion when the member audit fails", async () => {
    const home = ROUTE_MANIFEST.find((entry) => entry.method === "GET" && entry.path === "/")!;
    const event = eventFor("/");
    event.route = { id: "/" };
    const deletion = "__Host-two_join_result=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax";
    const resolve = vi.fn(async () => {
      await readOwners([SUBJECT], null);
      return new Response("home", {
        headers: { "content-type": "text/html", "set-cookie": deletion },
      });
    });
    const refused = await dispatchHookRequest(
      event,
      depsFor({ manifest: [{ ...home, enabled: true }], resolve, accessSink: async () => null }),
    );
    expect(resolve).toHaveBeenCalledOnce();
    await expectSanitizedRefusal(refused, true);
    expect(refused.headers.getSetCookie()).toEqual([]);

    const { sink } = recording();
    const released = await dispatchHookRequest(
      eventFor("/"),
      depsFor({ manifest: [{ ...home, enabled: true }], resolve, accessSink: async () => sink }),
    );
    expect(released.status).toBe(200);
    expect(released.headers.getSetCookie()).toContain(deletion);
  });
});
