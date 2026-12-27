import { describe, expect, it, vi } from "vitest";
import { loadHotzonesIndexData } from "../src/kit-hotzones";
import { emptyGrid } from "../src/hotzones/aggregates";
import {
  decideRoute,
  dispatchHookRequest,
  KIT_RENDERER_HEADER,
  KIT_RENDERER_VALUE,
  resolveRouteOwner,
  ROUTE_MANIFEST,
} from "../src/route-ownership";

const APP_URL = "https://next.example.test";

const get = (path: string) => new Request(new URL(path, APP_URL).href, { method: "GET" });

const eventFor = (path: string, method = "GET") => {
  const request = new Request(new URL(path, APP_URL).href, {
    method,
    headers: { host: "next.example.test" },
  });
  return { request, url: new URL(request.url), route: { id: path } };
};

const depsFor = () => ({
  appUrl: APP_URL,
  featuredImageHosts: "",
  resolveUnmatched: vi.fn(async () => new Response("unmatched")),
  resolve: vi.fn(async () => new Response("kit")),
});

describe("generic hot-zone signal family", () => {
  it.each([
    ["/hotzones/bogus", "GET", 404, "Unknown hot zone signal"],
    ["/hotzones/bogus?season=invalid", "GET", 400, "That season did not match"],
    ["/hotzones/bogus", "HEAD", 404, ""],
    ["/hotzones/bogus?season=&season=all", "HEAD", 400, ""],
    ["/hotzones/bogus?%73eason=2026-Q4&season=", "GET", 404, "Unknown hot zone signal"],
    ["/hotzones/%", "GET", 404, "Unknown hot zone signal"],
    ["/hotzones/%FF?season=invalid", "GET", 400, "That season did not match"],
    ["/hotzones/%5F%5Fdata.json", "GET", 404, "Unknown hot zone signal"],
    ["/hotzones/__data.json", "GET", 404, "Unknown hot zone signal"],
  ])("returns the shared refusal for %s %s before resolve", async (path, method, status, copy) => {
    const event = {
      ...eventFor(path, method),
      isDataRequest: path.endsWith("/__data.json"),
      route: { id: "/hotzones/[signal]" },
    };
    const deps = {
      ...depsFor(),
      hotzones: vi.fn(async () => new Response("throttle")),
    };
    const response = await dispatchHookRequest(event, deps);
    expect(response.status).toBe(status);
    expect(response.headers.get(KIT_RENDERER_HEADER)).toBe(KIT_RENDERER_VALUE);
    expect(response.headers.get("cache-control")).toBe("no-store, private");
    expect(response.headers.get("content-type")).toMatch(/^text\/html; charset=utf-8$/i);
    const body = await response.text();
    if (copy) expect(body).toContain(copy);
    else expect(body).toBe("");
    expect(deps.resolve).not.toHaveBeenCalled();
    expect(deps.hotzones).not.toHaveBeenCalled();
    expect(deps.resolveUnmatched).not.toHaveBeenCalled();
  });
});

describe("hot-zone Kit ownership (shipped manifest)", () => {
  it.each(["/hotzones", "/hotzones/joins", "/hotzones/voice", "/hotzones/games"])(
    "owns GET %s on Kit",
    (path) => {
      expect(resolveRouteOwner({ method: "GET", path })).toBe("kit");
    },
  );

  it("owns GET /leaderboards/members on Kit", () => {
    expect(resolveRouteOwner({ method: "GET", path: "/leaderboards/members" })).toBe("kit");
  });

  it("declares public reads for hot-zones and the member read for the board", () => {
    expect(decideRoute(get("/hotzones"))?.reads).toBe("public");
    expect(decideRoute(get("/hotzones/joins"))?.reads).toBe("public");
    expect(decideRoute(get("/hotzones/voice"))?.reads).toBe("public");
    expect(decideRoute(get("/hotzones/games"))?.reads).toBe("public");
    expect(decideRoute(get("/leaderboards/members"))).toEqual({
      method: "GET",
      path: "/leaderboards/members",
      enabled: true,
      reads: { resource: "leaderboard", action: "list", route: "leaderboards.members" },
    });
  });

  it("lets HEAD follow the GET entry and keeps POST on Hono", () => {
    expect(resolveRouteOwner({ method: "HEAD", path: "/hotzones" })).toBe("kit");
    expect(resolveRouteOwner({ method: "HEAD", path: "/leaderboards/members" })).toBe("kit");
    expect(resolveRouteOwner({ method: "POST", path: "/hotzones" })).toBe("unmatched");
    expect(resolveRouteOwner({ method: "POST", path: "/leaderboards/members" })).toBe("unmatched");
  });

  it("treats Kit data requests like their pages", () => {
    expect(resolveRouteOwner({ method: "GET", path: "/hotzones/__data.json" })).toBe("kit");
    expect(resolveRouteOwner({ method: "GET", path: "/leaderboards/members/__data.json" })).toBe(
      "kit",
    );
  });

  it("answers /hotzones/bogus on Kit (unknown signals never claim a grid)", () => {
    expect(resolveRouteOwner({ method: "GET", path: "/hotzones/bogus" })).toBe("kit");
  });

  it("dispatches a Kit-owned hot-zone request to resolve with the Kit marker", async () => {
    const event = eventFor("/hotzones/joins");
    const deps = depsFor();
    const response = await dispatchHookRequest(event, deps);
    expect(deps.resolve).toHaveBeenCalledOnce();
    expect(deps.resolveUnmatched).not.toHaveBeenCalled();
    expect(response.headers.get(KIT_RENDERER_HEADER)).toBe(KIT_RENDERER_VALUE);
    expect(await response.text()).toBe("kit");
  });

  it("keeps anonymous hot-zone telemetry outside member-data access auditing", async () => {
    const db = {} as never;
    const recordBoardViewFn = vi.fn(async () => {});
    const sessionFor = vi.fn(async () => {
      throw new Error("public hot-zone views must not read a session");
    });
    const accessSink = vi.fn(async () => async () => true);
    const deps = {
      ...depsFor(),
      sessionFor,
      accessSink,
      resolve: vi.fn(async () => {
        const data = await loadHotzonesIndexData({
          env: { APP_URL } as never,
          seasonParam: null,
          setHeaders: vi.fn(),
          dbForFn: async () => db,
          loadJoinsGridFn: async () => ({ cells: emptyGrid(), total: 3, eventCount: 2 }),
          recordBoardViewFn,
        });
        return new Response(JSON.stringify(data));
      }),
    };
    const response = await dispatchHookRequest(eventFor("/hotzones"), deps);
    expect(response.status).toBe(200);
    expect(deps.resolve).toHaveBeenCalledOnce();
    expect(deps.resolveUnmatched).not.toHaveBeenCalled();
    expect(recordBoardViewFn).toHaveBeenCalledExactlyOnceWith(
      db,
      {
        boardKey: "hotzones",
        scope: "overall",
        season: "all",
        resultCount: 3,
      },
      undefined,
      undefined,
    );
    expect(sessionFor).not.toHaveBeenCalled();
    expect(accessSink).not.toHaveBeenCalled();
  });

  it("dispatches the member board to resolve and an unowned path to resolveUnmatched", async () => {
    const board = eventFor("/leaderboards/members");
    const boardDeps = {
      ...depsFor(),
      sessionFor: async () => ({
        status: "authenticated" as const,
        session: {
          userId: "100000000000000301",
          username: "zxq-dispatch-member",
          avatar: null,
          member: true,
          moderator: false,
        },
        returnTo: null,
        joinResult: null,
        expiredWrite: null,
      }),
      accessSink: async () => async () => true,
    };
    const served = await dispatchHookRequest(board, boardDeps);
    expect(boardDeps.resolve).toHaveBeenCalledOnce();
    expect(boardDeps.resolveUnmatched).not.toHaveBeenCalled();
    expect(served.headers.get(KIT_RENDERER_HEADER)).toBe(KIT_RENDERER_VALUE);
    expect(await served.text()).toBe("kit");

    const control = eventFor("/unowned");
    const controlDeps = depsFor();
    const hono = await dispatchHookRequest(control, controlDeps);
    expect(controlDeps.resolveUnmatched).toHaveBeenCalledOnce();
    expect(controlDeps.resolve).not.toHaveBeenCalled();
    expect(hono.headers.get(KIT_RENDERER_HEADER)).toBeNull();
  });

  it("ships the new entries in ROUTE_MANIFEST with the exact method/paths", () => {
    for (const path of ["/hotzones", "/hotzones/joins", "/hotzones/voice", "/hotzones/games"]) {
      const entry = ROUTE_MANIFEST.find((e) => e.method === "GET" && e.path === path);
      expect(entry, `missing manifest entry GET ${path}`).toBeDefined();
      expect(entry?.enabled).toBe(true);
    }
    const board = ROUTE_MANIFEST.find(
      (e) => e.method === "GET" && e.path === "/leaderboards/members",
    );
    expect(board, "missing manifest entry GET /leaderboards/members").toBeDefined();
    expect(board?.enabled).toBe(true);
  });
});
