import { drizzle } from "drizzle-orm/pg-proxy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetAlertRateLimitForTests } from "../src/alerts";
import type { Db } from "../src/db/index";
import type { Env } from "../src/env";
import { observeHttpRequest } from "../src/http/request-observation";
import { dispatchHotzonesRequest, loadHotzonesIndexData } from "../src/kit-hotzones";
import { safeRequestId } from "../src/request-log";
import {
  dispatchHookRequest,
  type HookEventLike,
  KIT_RENDERER_HEADER,
} from "../src/route-ownership";
import app from "./app";

const BOARD_WARNING = "Board view unavailable for logging; serving results without recording.";
const THROTTLE_NULL_STORE_WARN = "Throttle store unavailable; allowing the request.";
const RAY = "abcdef0123456789-IAD";
const PATHS = ["/hotzones", "/hotzones/joins", "/hotzones/voice", "/hotzones/games"];
const READ_FAILURE = "fixture read failure with private query values";

function fixture({
  appUrl = "https://next.example.test",
  failure = "write",
  advance = (_ms: number) => {},
}: {
  appUrl?: string;
  failure?: "read" | "write" | "none";
  advance?: (ms: number) => void;
} = {}) {
  const inserts: unknown[][] = [];
  const reads: string[] = [];
  const db = drizzle(async (sql, params) => {
    if (sql.startsWith('insert into "board_view_logs"')) {
      inserts.push(params);
      advance(23);
      if (failure === "write") {
        throw new Error("fixture insert failure; this message must not be logged");
      }
      return { rows: [] };
    }
    if (sql.includes('from "join_attempts"')) {
      reads.push("joins");
      if (failure === "read") {
        advance(70_000);
        throw Object.assign(new Error(READ_FAILURE), { name: "PostgresError", code: "57014" });
      }
      advance(17);
      return { rows: [[0, 0, 5]] };
    }
    if (sql.includes('from "events"')) {
      reads.push("events");
      return { rows: [[2]] };
    }
    if (sql.startsWith("SET LOCAL") || sql.startsWith("select set_config(")) return { rows: [] };
    throw new Error(`Unexpected fixture SQL: ${sql}`);
  });
  Object.assign(db, {
    transaction: async <T>(run: (tx: Db) => Promise<T>) => run(db as unknown as Db),
  });
  const env = {
    APP_URL: appUrl,
    DISCORD_CLIENT_ID: "client-id",
    DISCORD_GUILD_ID: "326474832151838730",
    DISCORD_INVITE_URL: "https://discord.gg/invite",
    DISCORD_CLIENT_SECRET: "client-secret",
    DISCORD_BOT_TOKEN: "bot-token",
    SESSION_SECRET: "test-session-secret-at-least-32-bytes-long",
    get ADMIN_DB() {
      advance(3);
      return db;
    },
  } as unknown as Env;
  return { env, inserts, reads };
}

beforeEach(() => {
  __resetAlertRateLimitForTests();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe.each(PATHS)("%s board warning joins to http.request", (path) => {
  it.each([
    ["valid cf-ray", RAY],
    ["invalid cf-ray", "not-a-ray!!"],
    ["no cf-ray", undefined],
  ] as const)("preserves the request join with %s", async (_label, ray) => {
    const { env, inserts } = fixture();
    const response = await app.request(
      path,
      { headers: ray === undefined ? {} : { "cf-ray": ray } },
      env,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toContain(path.slice(1));

    const requestId = response.headers.get("x-request-id");
    expect(typeof requestId).toBe("string");
    expect(safeRequestId(requestId)).toBe(requestId);
    if (ray === RAY) expect(requestId).toBe(RAY);
    else if (ray !== undefined) expect(requestId).not.toBe(ray);

    const calls = vi.mocked(console.warn).mock.calls;
    const unexpected = calls.filter(
      ([msg]) => msg !== BOARD_WARNING && msg !== THROTTLE_NULL_STORE_WARN,
    );
    expect(unexpected).toEqual([]);
    expect(calls.filter(([msg]) => msg === BOARD_WARNING)).toHaveLength(1);
    expect(console.warn).toHaveBeenCalledWith(BOARD_WARNING, {
      exception: "DrizzleQueryError",
      request_id: requestId,
    });
    const requests = vi
      .mocked(console.log)
      .mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>)
      .filter((line) => line.event === "http.request");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      request_id: requestId,
      route: path === "/hotzones" ? "/hotzones" : "/hotzones/:signal",
      status: 200,
    });
    if (path !== "/hotzones") expect(requests[0]).not.toHaveProperty("hotzones_read");
  });
});

it.each(["none", "read", "write"] as const)(
  "correlates the Kit read timings with the response when fixture failure is %s",
  async (failure) => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const appUrl = "https://togetherweown.com";
    const { env, inserts, reads } = fixture({
      appUrl,
      failure,
      advance: (ms) => {
        now += ms;
      },
    });
    const url = new URL("/hotzones?season=2026&fixture=private-value", appUrl);
    const request = new Request(url, { headers: { accept: "text/html", "cf-ray": RAY } });
    const honoFetch = vi.fn(async () => new Response("unexpected Hono route"));
    const resolve = async ({ locals }: HookEventLike) => {
      const headers = new Headers({ "content-type": "text/html" });
      try {
        const { requestId } = locals as { requestId: string };
        await loadHotzonesIndexData({
          env,
          seasonParam: url.searchParams.get("season"),
          setHeaders: (values) => {
            for (const [name, value] of Object.entries(values)) headers.set(name, value);
          },
          dbForFn: async ({ env }) => (env as unknown as { ADMIN_DB: Db }).ADMIN_DB,
          requestId,
        });
        return new Response("grid", { headers });
      } catch (error) {
        return new Response(null, { status: (error as { status: number }).status, headers });
      }
    };
    const response = await observeHttpRequest(request, undefined, () =>
      dispatchHookRequest(
        { request, url, route: { id: "/hotzones" } },
        {
          appUrl,
          resolve,
          honoFetch,
          hotzones: (request, render, id) =>
            dispatchHotzonesRequest(request, env, render, async () => null, id),
        },
      ),
    );

    const failed = failure === "read";
    const status = failed ? 503 : 200;
    expect(honoFetch).not.toHaveBeenCalled();
    expect(response.headers.get(KIT_RENDERER_HEADER)).toBe("kit");
    expect(response.status).toBe(status);
    expect(response.headers.get("x-request-id")).toBe(RAY);
    expect(response.headers.get("cache-control")).toBe(
      failed ? "private, no-store" : "public, max-age=300",
    );
    if (!failed) expect(response.headers.get("vary")).toContain("Cookie");
    expect(reads).toEqual(failed ? ["joins"] : ["joins", "events"]);
    expect(inserts).toHaveLength(failed ? 0 : 1);
    if (!failed) expect(inserts[0]).toEqual(expect.arrayContaining(["hotzones", "2026", 5]));

    const requests = vi
      .mocked(console.log)
      .mock.calls.map(([line]) => JSON.parse(String(line)))
      .filter((line) => line.event === "http.request");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ request_id: RAY, route: "/hotzones", status });
    expect(requests[0].hotzones_read).toEqual({
      outcome: failed ? "failed" : "completed",
      phase_ms: failed
        ? { db_handle: 3, joins_grid: 60_000 }
        : { db_handle: 3, joins_grid: 17, board_view: 23 },
    });

    const alerts = vi
      .mocked(console.error)
      .mock.calls.map(([line]) => JSON.parse(String(line)))
      .filter((line) => line.event === "error.alert");
    expect(alerts).toHaveLength(failed ? 1 : 0);
    if (failed) {
      expect(alerts[0]).toMatchObject({ request_id: RAY, route: "/hotzones", status });
      expect(JSON.stringify(alerts[0])).not.toContain(READ_FAILURE);
    }
    const warnings = vi.mocked(console.warn).mock.calls.filter(([line]) => line === BOARD_WARNING);
    expect(warnings).toHaveLength(failure === "write" ? 1 : 0);
  },
);
