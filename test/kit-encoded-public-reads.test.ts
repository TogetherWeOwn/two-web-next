import { drizzle } from "drizzle-orm/postgres-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import * as reads from "../src/events/reads";
import hono from "../src/index";
import { calendarRow } from "./helpers/ics-wire-fixture";
import { env } from "./helpers/member-data";
import site from "./helpers/site-app";

const aliases = [
  ["/ll%6ds.txt", "/llms.txt", "text/markdown; charset=utf-8"],
  ["/openapi%2Ejson", "/openapi.json", "application/json"],
  ["/api/public/%6Aoin", "/api/public/join", "application/json; charset=UTF-8"],
  ["/about%2Emd", "/about.md", "text/markdown; charset=utf-8"],
  ["/tools/crossplay%2dchecker.md", "/tools/crossplay-checker.md", "text/markdown; charset=utf-8"],
  ["/events%2Emd", "/events.md", "text/markdown; charset=utf-8"],
  ["/events%2Erss", "/events.rss", "application/rss+xml; charset=utf-8"],
  ["/%65vents.rss", "/events.rss", "application/rss+xml; charset=utf-8"],
  ["/events%2eics?game=Chess", "/events.ics?game=Chess", "text/calendar; charset=utf-8"],
] as const;

afterEach(() => {
  vi.restoreAllMocks();
});

async function read(path: string, method: "GET" | "HEAD", flags?: Partial<Env>, etag?: string) {
  const fallback = vi.spyOn(hono, "fetch").mockClear();
  const response = await site.request(
    path,
    { method, headers: etag ? { "if-none-match": etag } : {} },
    { ...env, ADMIN_DB: drizzle.mock(), ...flags },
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

describe.each(aliases)("%s", (encoded, literal, mime) => {
  it.each(["GET", "HEAD"] as const)("keeps %s on Kit", async (method) => {
    // Keep the remaining max-age of cached public JSON stable across requests.
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    vi.spyOn(reads, "listFeed").mockResolvedValue([calendarRow({ game: "Chess" })]);
    const baseline = await read(literal, "GET");
    expect(baseline).toMatchObject({ calls: 0, marker: "kit" });
    const { wire } = baseline;
    expect(wire.status).toBe(200);
    expect(wire.type).toBe(mime);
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
    expect(direct.wire).toEqual(expected);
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
    expect([direct, cached].map(({ calls, marker }) => ({ calls, marker }))).toEqual([
      { calls: 0, marker: "kit" },
      { calls: 0, marker: "kit" },
    ]);
  });
});

it("keeps catalog discovery on Kit", async () => {
  const flags = {
    IGDB_GAMES_ENABLED: "true",
    GAMES_INDEX_ENABLED: "true",
    DEALS_HUB_ENABLED: "true",
  };
  const literal = await read("/llms.txt", "GET", flags);
  expect(literal).toMatchObject({ calls: 0, marker: "kit", wire: { status: 200 } });
  expect(literal.wire.body).toContain(`[Games](${env.APP_URL}/games)`);
  expect(literal.wire.body).toContain(`[Game deals](${env.APP_URL}/deals)`);
  const etag = literal.wire.etag;
  if (!etag) throw new Error("Missing catalog ETag");
  for (const method of ["GET", "HEAD"] as const) {
    const wire = method === "GET" ? literal.wire : { ...literal.wire, body: "" };
    expect(await read("/ll%6ds.txt", method, flags)).toEqual({ calls: 0, marker: "kit", wire });
    expect(await read("/ll%6ds.txt", method, flags, etag)).toMatchObject({
      calls: 0,
      marker: "kit",
      wire: { status: 304, body: "", etag, cookie: null },
    });
  }
});

it("keeps the catalog sitemap on the robots alias", async () => {
  const flags = { IGDB_GAMES_ENABLED: "true" };
  const literal = await read("/robots.txt", "GET", flags);
  const alias = await read("/robot%73.txt", "GET", flags);
  expect(alias).toEqual(literal);
  expect(alias.calls).toBe(0);
  expect(alias.wire.body).toContain("/sitemap_index.xml?catalog=index");
});

it.each([
  ["/robot%73.txt", "/robots.txt", 200, null],
  ["/.well-known/%73ecurity.txt", "/.well-known/security.txt", 200, null],
  ["/sitemap%2exml", "/sitemap.xml", 301, "/sitemap_index.xml"],
  ["/%64iscord", "/discord", 302, env.DISCORD_INVITE_URL],
  ["/%63ommunity", "/community", 302, "/"],
  ["/%6cogin?next=%2Fevents", "/login?next=%2Fevents", 302, "/auth/discord?next=%2Fevents"],
] as const)("serves %s", async (encoded, literal, status, location) => {
  const { wire } = await read(literal, "GET");
  expect(wire).toMatchObject({ status, location, cookie: null, etag: null });
  if (status === 200) {
    expect(wire.type).toContain("text/plain");
    expect(wire.cache).toBe("public, max-age=3600");
    expect(wire.body.length).toBeGreaterThan(0);
  } else {
    expect(wire.body).toBe("");
    if (status === 302) expect(wire.cache).toBe("no-store, private");
  }
  for (const method of ["GET", "HEAD"] as const) {
    const expected = method === "GET" ? wire : { ...wire, body: "" };
    expect(await read(encoded, method)).toEqual({ calls: 0, marker: "kit", wire: expected });
  }
});

it.each([
  "/ll%256ds.txt",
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
