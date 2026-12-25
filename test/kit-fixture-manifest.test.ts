import { describe, expect, it, vi } from "vitest";
import { env } from "./helpers/member-data";
import { queueBoardView, recordQueuedBoardView } from "../src/hotzones/board-log";
import {
  dispatchHookRequest,
  fixtureManifestFor,
  KIT_RENDERER_HEADER,
  KIT_RENDERER_VALUE,
  ROUTE_MANIFEST,
} from "../src/route-ownership";

describe("fixtureManifestFor (Kit parity fixture only)", () => {
  it("adds attendance only to the opted-in loopback fixture manifest", () => {
    const path = "/admin/attendance";
    expect(ROUTE_MANIFEST.some((route) => route.path === path)).toBe(false);
    expect(
      fixtureManifestFor({
        APP_URL: "http://127.0.0.1:8788",
        includeReconciliation: true,
      })?.some((route) => route.path === path),
    ).toBe(false);
    for (const APP_URL of ["https://127.0.0.1:8788", "http://next.example.test"]) {
      expect(fixtureManifestFor({ APP_URL, includeAttendance: true })).toBeUndefined();
    }
    expect(
      fixtureManifestFor({ APP_URL: "http://127.0.0.1:8788", includeAttendance: true }),
    ).toEqual([
      ...ROUTE_MANIFEST,
      {
        method: "GET",
        path,
        enabled: true,
        reads: { resource: "event_attendance", action: "view", route: "admin.attendance.show" },
      },
    ]);
  });

  it.each([
    ["GET", "/admin/attendance", false, false],
    ["GET", "/admin/attendance/__data.json", true, true],
    ["GET", "/admin/attendance/", true, false],
    ["HEAD", "/admin/attendance", true, false],
    ["POST", "/admin/attendance", true, false],
  ] as const)(
    "keeps %s %s on Hono when off or outside the fixture document",
    async (method, requestPath, fixtureAdminAttendance, isDataRequest) => {
      const appUrl = "http://127.0.0.1:8788";
      const path = "/admin/attendance";
      const request = new Request(appUrl + requestPath, { method });
      const resolveUnmatched = vi.fn(async () => new Response(null, { status: 404 }));
      const resolve = vi.fn(async () => new Response("unexpected fixture"));
      const sessionFor = vi.fn();
      const response = await dispatchHookRequest(
        { request, url: new URL(appUrl + path), route: { id: path }, isDataRequest },
        { appUrl, resolveUnmatched, resolve, sessionFor, fixtureAdminAttendance },
      );
      expect(response.status).toBe(404);
      expect(resolveUnmatched).toHaveBeenCalledExactlyOnceWith(request);
      expect(resolve).not.toHaveBeenCalled();
      expect(sessionFor).not.toHaveBeenCalled();
    },
  );

  it("returns no override without a fixture flag or off HTTP loopback", () => {
    expect(fixtureManifestFor({ APP_URL: "http://127.0.0.1:8788" })).toBeUndefined();
    for (const APP_URL of [
      "https://127.0.0.1:8788",
      "https://localhost:8788",
      "https://[::1]:8788",
      "https://next.togetherweown.com",
      "http://next.togetherweown.com",
      "http://192.168.1.10:8788",
    ]) {
      expect(fixtureManifestFor({ APP_URL, includeReconciliation: true }), APP_URL).toBeUndefined();
    }
    expect(
      fixtureManifestFor({ APP_URL: "http://[::1]:8788", includeReconciliation: true }),
    ).toBeDefined();
  });

  it("records the board view queued by the load only after the boundary releases the 200", async () => {
    const recordFn = vi.fn(async () => {});
    const db = {} as never;
    const request = new Request("http://127.0.0.1:8788/leaderboards/members", {
      headers: { host: "127.0.0.1:8788" },
    });
    const res = await dispatchHookRequest(
      { request, url: new URL(request.url), route: { id: "/leaderboards/members" } },
      {
        appUrl: "http://127.0.0.1:8788",
        resolveUnmatched: vi.fn(async () => new Response("unmatched")),
        resolve: vi.fn(async (event) => {
          queueBoardView(event.locals, db, {
            boardKey: "members",
            scope: "overall",
            season: "all",
            resultCount: 2,
          });
          expect(recordFn).not.toHaveBeenCalled();
          return new Response("kit board");
        }),
        sessionFor: async () => ({
          status: "authenticated",
          session: {
            userId: "100000000000000101",
            username: "zxq-fixture-member",
            avatar: null,
            member: true,
            moderator: false,
          },
          returnTo: null,
          joinResult: null,
          expiredWrite: null,
        }),
        accessSink: async () => async () => true,
        afterMemberRead: (event, response) =>
          recordQueuedBoardView(event.locals, response.status, recordFn),
      },
    );
    expect(res.status).toBe(200);
    expect(recordFn).toHaveBeenCalledTimes(1);
    expect(recordFn).toHaveBeenCalledWith(
      db,
      {
        boardKey: "members",
        scope: "overall",
        season: "all",
        resultCount: 2,
      },
      undefined,
      undefined,
    );
  });
});

it.each(["GET", "HEAD"])(
  "%s dispatches recovery without a Kit session read and returns a Kit miss for data URLs",
  async (method) => {
    const appUrl = "http://127.0.0.1:8788";
    const url = new URL("/auth/recover", appUrl);
    const request = new Request(url, { method });
    const event = { request, url, route: { id: "/auth/recover" } };
    const refusal = new Response(null, { status: 429 });
    const recoveryPage = vi.fn(async () => refusal);
    const deps = {
      appUrl,
      publicEnv: { ...env, APP_URL: appUrl },
      notFoundPage: async () => "not found",
      recoveryPage,
      resolve: vi.fn(),
      sessionFor: vi.fn(),
      resolveUnmatched: vi.fn(async () => new Response(null, { status: 404 })),
    };
    expect(await dispatchHookRequest(event, deps)).toBe(refusal);
    expect(recoveryPage).toHaveBeenCalledExactlyOnceWith(
      request,
      expect.any(Function),
      expect.any(String),
    );
    expect(deps.sessionFor).not.toHaveBeenCalled();
    expect(deps.resolve).not.toHaveBeenCalled();
    expect(deps.resolveUnmatched).not.toHaveBeenCalled();

    const data = new Request(new URL("/auth/recover/__data.json", appUrl), { method });
    const response = await dispatchHookRequest(
      { ...event, request: data, isDataRequest: true },
      deps,
    );
    expect(response.status).toBe(404);
    expect(response.headers.get(KIT_RENDERER_HEADER)).toBe(KIT_RENDERER_VALUE);
    expect(deps.resolveUnmatched).not.toHaveBeenCalled();
    expect(recoveryPage).toHaveBeenCalledTimes(1);
  },
);

describe("fixtureManifestFor (reconciliation)", () => {
  it("adds only the unreleased reconciliation routes and never mutates the shipped manifest", () => {
    const shipped = structuredClone(ROUTE_MANIFEST);
    const manifest = fixtureManifestFor({
      APP_URL: "http://127.0.0.1:8788",
      includeReconciliation: true,
    });
    expect(manifest?.slice(0, ROUTE_MANIFEST.length)).toEqual(shipped);
    expect(
      manifest?.slice(ROUTE_MANIFEST.length).map(({ method, path }) => `${method} ${path}`),
    ).toEqual([
      "GET /admin/reconciliation",
      "GET /admin/reconciliation/:key",
      "POST /admin/reconciliation/:key",
    ]);
    expect(ROUTE_MANIFEST).toEqual(shipped);
  });
});
