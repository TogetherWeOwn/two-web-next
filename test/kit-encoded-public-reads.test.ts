import { drizzle } from "drizzle-orm/postgres-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as reads from "../src/events/reads";
import hono from "../src/index";
import { calendarRow } from "./helpers/ics-wire-fixture";
import { env } from "./helpers/member-data";
import site from "./helpers/site-app";

const aliases = [
  ["/about%2Emd", "/about.md", "KIT_ROUTE_STATIC_TEXT", "text/markdown"],
  [
    "/tools/crossplay%2dchecker.md",
    "/tools/crossplay-checker.md",
    "KIT_ROUTE_STATIC_TEXT",
    "text/markdown",
  ],
  ["/events%2Emd", "/events.md", "KIT_ROUTE_EVENT_MARKDOWN", "text/markdown"],
  ["/events%2Erss", "/events.rss", "KIT_ROUTE_FEEDS", "application/rss+xml"],
  ["/%65vents.rss", "/events.rss", "KIT_ROUTE_FEEDS", "application/rss+xml"],
  ["/events%2eics?game=Chess", "/events.ics?game=Chess", "KIT_ROUTE_FEEDS", "text/calendar"],
] as const;

afterEach(() => {
  vi.restoreAllMocks();
});

type Switch = (typeof aliases)[number][2];

async function read(path: string, method: "GET" | "HEAD", rollback?: Switch, etag?: string) {
  const fallback = vi.spyOn(hono, "fetch").mockClear();
  const response = await site.request(
    path,
    { method, headers: etag ? { "if-none-match": etag } : {} },
    { ...env, ADMIN_DB: drizzle.mock(), ...(rollback && { [rollback]: "false" }) },
  );
  const { headers, status } = response;
  return {
    calls: fallback.mock.calls.length,
    marker: headers.get("x-two-renderer"),
    wire: {
      status,
      body: await response.text(),
      type: headers.get("content-type"),
      cache: headers.get("cache-control"),
      etag: headers.get("etag"),
      disposition: headers.get("content-disposition"),
      robots: headers.get("x-robots-tag"),
      location: headers.get("location"),
      cookie: headers.get("set-cookie"),
    },
  };
}

describe.each(aliases)("%s", (encoded, literal, flag, mime) => {
  it.each(["GET", "HEAD"] as const)("keeps %s on Kit unless rolled back", async (method) => {
    vi.spyOn(reads, "listFeed").mockResolvedValue([calendarRow({ game: "Chess" })]);
    const baseline = await read(literal, "GET");
    expect(baseline).toMatchObject({ calls: 0, marker: "kit" });
    const { wire } = baseline;
    expect(wire.status).toBe(200);
    expect(wire.type).toBe(mime + "; charset=utf-8");
    expect(wire.cache).toContain("public");
    if (!wire.etag) throw new Error(`Missing ETag for ${literal}`);
    expect(wire.cookie).toBeNull();
    expect(wire.location).toBeNull();
    expect(wire.body.length).toBeGreaterThan(0);
    const expected = method === "HEAD" ? { ...wire, body: "" } : wire;
    if (method === "HEAD") {
      expect(await read(literal, method)).toEqual({ calls: 0, marker: "kit", wire: expected });
    }
    const direct = await read(encoded, method);
    const rollback = await read(encoded, method, flag);
    expect(direct.wire).toEqual(expected);
    expect(rollback).toEqual({ calls: 1, marker: null, wire: expected });
    const cached = await read(encoded, method, undefined, wire.etag);
    expect(cached.wire).toMatchObject({
      status: 304,
      body: "",
      etag: wire.etag,
      cache: wire.cache,
      cookie: null,
      type: null,
      disposition: null,
      location: null,
    });
    expect(await read(encoded, method, flag, wire.etag)).toEqual({
      calls: 1,
      marker: null,
      wire: cached.wire,
    });
    expect([direct, cached].map(({ calls, marker }) => ({ calls, marker }))).toEqual([
      { calls: 0, marker: "kit" },
      { calls: 0, marker: "kit" },
    ]);
  });
});

it.each([
  "/tools%2Fcrossplay-checker.md",
  "/events%3Frss",
  "/events.rss%23fragment",
  "/about%ZZmd",
  "/events%E0%A4%A",
  "/about%252Emd",
  "/events%252Erss",
])("keeps %s outside the public resources", async (path) => {
  for (const method of ["GET", "HEAD"] as const) {
    const response = await site.request(path, { method, headers: { accept: "text/html" } }, env);
    expect(response.status).toBe(404);
    expect(response.headers.has("location")).toBe(false);
    expect(response.headers.has("set-cookie")).toBe(false);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("cache-control")).toContain("no-store");
    const body = await response.text();
    if (method === "HEAD") expect(body).toBe("");
    else expect(body).toContain("<!doctype html>");
  }
});
