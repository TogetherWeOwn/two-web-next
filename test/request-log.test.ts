import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import app from "./app";
import { registerErrorHandlers } from "../src/errors";
import type { Env } from "../src/env";
import { memberReadBoundary } from "../src/member-reads";
import { __resetAlertRateLimitForTests } from "../src/alerts";
import { newRequestId, requestLog, safeRequestId } from "../src/request-log";
import { selectRequestId } from "../src/http/request-log";
import { fetchApp } from "./helpers/fetch-app";

// Lets one test make the real app's outer post-processing throw.
const post = vi.hoisted(() => ({ fail: false }));
vi.mock("../src/headers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/headers")>();
  return {
    ...actual,
    robotsTag: async (...args: Parameters<typeof actual.robotsTag>) => {
      await actual.robotsTag(...args);
      if (post.fail) throw new RangeError("post-processing cookie-secret");
    },
  };
});

const env = {
  APP_URL: "https://example.test",
  SESSION_SECRET: "fixture-only",
  DISCORD_INVITE_URL: "https://discord.gg/invite",
} as Env;
const RAY = "0123456789abcdef-LHR";
const VERSION = "12345678-1234-1234-1234-123456789abc";
const PERSONAL = [
  "cookie-secret",
  "bearer-secret",
  "query-secret",
  "198.51.100.42",
  "123456789012345678",
];
afterEach(() => {
  post.fail = false;
  vi.restoreAllMocks();
  __resetAlertRateLimitForTests();
});

function logs(spy: { mock: { calls: unknown[][] } }) {
  return spy.mock.calls.map(([line]) => JSON.parse(String(line)));
}

function fixture() {
  const router = new Hono<{ Bindings: Env }>();
  router.use("*", requestLog);
  registerErrorHandlers(router);
  router.get("/members/:user", (c) => c.text("ok"));
  router.get("/boom/:id", () => {
    const failure = new Error(PERSONAL.join(" "));
    Object.defineProperty(failure, "constructor", { value: { name: PERSONAL[0] } });
    throw failure;
  });
  router.get("/redirect", (c) => c.redirect("/members/123", 302));
  router.get("/denied", (c) => c.text("Forbidden", 403));
  router.get("/limited", (c) => c.json({ error: "throttled" }, 429));
  router.get("/cached", (c) => c.body(null, 304));
  router.use("/admin/*", async (c) => c.text("Forbidden", 403));
  const child = new Hono();
  child.get("/events/:id", (c) => c.text("event"));
  router.route("/admin", child);
  const publicChild = new Hono();
  publicChild.get("/items/:id", (c) => c.text("item"));
  router.route("/api", publicChild);
  return router;
}

describe("structured request logs (local fixtures only)", () => {
  it("emits exactly one allowlisted JSON line with a Ray ID and no request data", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const req = new Request(`https://example.test/members/${PERSONAL[4]}?token=${PERSONAL[2]}`, {
      headers: {
        "cf-ray": RAY,
        "x-request-id": "client-controlled",
        cookie: PERSONAL[0]!,
        authorization: `Bearer ${PERSONAL[1]}`,
        "cf-connecting-ip": PERSONAL[3]!,
      },
    });
    Object.defineProperty(req, "cf", { value: { colo: "LHR", city: "private-city" } });
    const res = await fixture().fetch(req, { ...env, CF_VERSION_METADATA: { id: VERSION } });
    expect(res.headers.get("x-request-id")).toBe(RAY);
    expect(log).toHaveBeenCalledTimes(1);
    expect(logs(log)).toEqual([
      {
        event: "http.request",
        request_id: RAY,
        method: "GET",
        route: "/members/:user",
        status: 200,
        duration_ms: expect.any(Number),
        colo: "LHR",
        error_class: null,
        worker_version_id: VERSION,
        build_sha: null,
        release: null,
      },
    ]);
    expect(logs(log)[0].duration_ms).toBeGreaterThanOrEqual(0);
    for (const value of [...PERSONAL, "client-controlled", "private-city"])
      expect(JSON.stringify(log.mock.calls)).not.toContain(value);
  });

  it.each([
    ["/redirect", 302, "/redirect"],
    ["/denied", 403, "/denied"],
    ["/limited", 429, "/limited"],
    ["/cached", 304, "/cached"],
    ["/missing/private-id?secret=secret", 404, "unmatched"],
    ["/api/items/private-id", 200, "/api/items/:id"],
    ["/admin/events/private-id", 403, "/admin/events/:id"],
  ])("logs final status and an ID for %s", async (path, status, route) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const res = await fixture().request(path, {}, env);
    const id = res.headers.get("x-request-id");
    expect(id).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    expect(logs(log)).toEqual([
      expect.objectContaining({ request_id: id, route, status, colo: null }),
    ]);
    expect(res.status).toBe(status);
    expect(JSON.stringify(log.mock.calls)).not.toContain("private-id");
  });

  it("alerts once for an admin read error handled inside the member boundary", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const router = new Hono<{ Bindings: Env }>();
    router.use("*", requestLog);
    registerErrorHandlers(router);
    router.use("/admin/roster", (c, next) =>
      memberReadBoundary(
        c,
        { viewer: "123456789012345678", resource: "admin", action: "view", route: "admin.roster" },
        async () => true,
        next,
      ),
    );
    router.get("/admin/roster", () => {
      throw new TypeError("private member-read failure");
    });

    const response = await router.request("/admin/roster", {}, env);
    const requestId = response.headers.get("x-request-id");
    expect(response.status).toBe(503);
    const alerts = error.mock.calls
      .map(([line]) => (typeof line === "string" && line.startsWith("{") ? JSON.parse(line) : null))
      .filter((line) => line?.event === "error.alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      event: "error.alert",
      exception: "TypeError",
      method: "GET",
      route: "/admin/roster",
      request_id: requestId,
    });
    expect(error).toHaveBeenCalledWith("Member request failed; refusing contents.", {
      exception: "TypeError",
      request_id: requestId,
    });
    expect(logs(log)).toContainEqual(
      expect.objectContaining({ request_id: requestId, route: "/admin/roster", status: 503 }),
    );
    expect(JSON.stringify(error.mock.calls)).not.toContain("private member-read failure");
  });

  it("correlates a handled 500 with its alert without logging the exception message", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await fixture().request(
      "/boom/private-id?token=query-secret",
      { headers: { "cf-ray": RAY } },
      env,
    );
    expect(res.status).toBe(500);
    expect(res.headers.get("x-request-id")).toBe(RAY);
    expect(logs(log)).toEqual([
      expect.objectContaining({ request_id: RAY, status: 500, route: "/boom/:id" }),
    ]);
    const alerts = error.mock.calls.filter(
      ([line]) => typeof line === "string" && line.startsWith("{"),
    );
    expect(alerts).toHaveLength(1);
    expect(JSON.parse(String(alerts[0]![0]))).toMatchObject({
      event: "error.alert",
      request_id: RAY,
      route: "/boom/:id",
    });
    for (const value of [...PERSONAL, "private-id"])
      expect(JSON.stringify([...log.mock.calls, ...error.mock.calls])).not.toContain(value);
  });

  it("names the handler that responded when static and param routes overlap", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const router = new Hono();
    router.use("*", requestLog);
    router.get("/events/new", (c) => c.text("form"));
    router.get("/events/skip", (_c, next) => next());
    router.get("/events/:key", (c) => c.text("event"));
    for (const [path, route] of [
      ["/events/new", "/events/new"],
      ["/events/skip", "/events/:key"],
      ["/events/abc", "/events/:key"],
    ] as const) {
      log.mockClear();
      expect((await router.request(path)).status).toBe(200);
      expect(logs(log)).toEqual([expect.objectContaining({ route, status: 200 })]);
    }
  });

  it("tags and logs the final 500 when the real app's outer post-processing throws", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    post.fail = true;
    const res = await app.request(
      "/discord?token=query-secret",
      { headers: { "cf-ray": RAY, cookie: "s=cookie-secret" } },
      env as never,
    );
    expect(res.status).toBe(500);
    expect(res.headers.get("x-request-id")).toBe(RAY);
    expect(logs(log)).toEqual([
      expect.objectContaining({
        event: "http.request",
        route: "/discord",
        status: 500,
        request_id: RAY,
      }),
    ]);
    const alerts = error.mock.calls.filter(
      ([line]) => typeof line === "string" && line.startsWith("{"),
    );
    expect(alerts.map(([line]) => JSON.parse(String(line)))).toEqual([
      expect.objectContaining({
        event: "error.alert",
        exception: "RangeError",
        route: "/discord",
        request_id: RAY,
      }),
    ]);
    for (const value of ["cookie-secret", "query-secret"])
      expect(JSON.stringify([...log.mock.calls, ...error.mock.calls])).not.toContain(value);
  });

  it("logs downstream response replacements, not the original 200", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const router = new Hono();
    router.use("*", requestLog);
    router.use("*", async (c, next) => {
      await next();
      c.res = c.text("unavailable", 503);
    });
    router.get("/read", (c) => c.text("ok"));
    const res = await router.request("/read");
    expect(res.status).toBe(503);
    expect(logs(log)).toEqual([
      expect.objectContaining({ status: 503, request_id: res.headers.get("x-request-id") }),
    ]);
  });

  it.each(["cookie-secret", "123456789012345678", "0123456789abcdef-IP-secret"])(
    "rejects forged cf-ray %s",
    async (ray) => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const res = await fixture().request("/denied", { headers: { "cf-ray": ray } }, env);
      expect(res.headers.get("x-request-id")).not.toBe(ray);
      expect(res.headers.get("x-request-id")).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
      expect(logs(log)).toEqual([
        expect.objectContaining({ request_id: res.headers.get("x-request-id"), status: 403 }),
      ]);
      expect(JSON.stringify(log.mock.calls)).not.toContain(ray);
    },
  );

  it("adds the header to HEAD responses and only accepts a colo code", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const req = new Request("https://example.test/members/private-id", {
      method: "HEAD",
      headers: { "cf-ray": RAY },
    });
    Object.defineProperty(req, "cf", { value: { colo: "198.51.100.42" } });
    const res = await fixture().fetch(req, env);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
    expect(res.headers.get("x-request-id")).toBe(RAY);
    expect(logs(log)).toEqual([
      expect.objectContaining({ method: "HEAD", route: "/members/:user", colo: null }),
    ]);
    expect(JSON.stringify(log.mock.calls)).not.toContain("198.51.100.42");
  });

  it.each([RAY, "0123456789abcdef", "01ARYZ6S41TSV4RRFFQ69G5FAV"])(
    "preserves a valid correlation ID %s",
    (value) => {
      expect(selectRequestId(value)).toBe(value);
    },
  );

  it.each([undefined, null, "", "cookie-secret", "invalid-ray"])(
    "generates a ULID for an invalid or missing cf-ray %s",
    (value) => {
      expect(selectRequestId(value)).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    },
  );

  it("generates unique ULIDs with the timestamp encoded in the first ten characters", () => {
    vi.spyOn(Date, "now").mockReturnValue(1469918176385);
    const ids = Array.from({ length: 100 }, () => newRequestId());
    expect(new Set(ids).size).toBe(100);
    for (const id of ids) {
      expect(id.slice(0, 10)).toBe("01ARYZ6S41");
      expect(safeRequestId(id)).toBe(id);
    }
    expect(safeRequestId("8" + ids[0]!.slice(1))).toBeUndefined();
  });

  it("is mounted on the real app including errors, redirects and guarded sub-apps", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    for (const [method, path, status, route] of [
      ["GET", "/up", 503, "/up"],
      ["GET", "/discord", 302, "/discord"],
      ["GET", "/members/123456789012345678", 302, "/members/:user"],
      ["GET", "/admin/events/123456789012345678", 302, "/admin/events/:key"],
      ["GET", "/admin/events/new", 302, "/admin/events/new"],
      ["GET", "/no-such-path/123456789012345678", 404, "unmatched"],
      // An invalid event key and a disabled probe both refuse without touching external services.
      ["GET", "/e/123456789012345678.md?token=query-secret", 404, "/e/:file{.+\\.md}"],
      ["POST", "/__probe/alert?token=query-secret", 404, "/__probe/alert"],
    ] as const) {
      log.mockClear();
      const res = await fetchApp(
        new Request(new URL(path, env.APP_URL), {
          method,
          headers: { "cf-ray": RAY, origin: env.APP_URL },
        }),
        env,
        {} as ExecutionContext,
      );
      expect(res.status).toBe(status);
      expect(res.headers.get("x-request-id")).toBe(RAY);
      expect(logs(log)).toEqual([expect.objectContaining({ route, status, request_id: RAY })]);
      expect(JSON.stringify(log.mock.calls)).not.toContain("123456789012345678");
      expect(JSON.stringify(log.mock.calls)).not.toContain("query-secret");
    }
  });
});
