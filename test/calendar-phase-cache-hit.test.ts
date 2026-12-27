import { afterEach, expect, it, vi } from "vitest";
import { __resetAnonEventCacheForTests } from "../src/events/anon-cache";
import * as shared from "../src/events/routes-shared";
import { gameRecoveryFixture } from "./helpers/calendar-game-recovery";
import { env } from "./helpers/member-data";
import { siteApp } from "./helpers/site-app";

const RELEASE = "0123456789abcdef0123456789abcdef01234567";
const RAY = "fedcba9876543210-DFW";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  __resetAnonEventCacheForTests();
});

it("times a staging Kit cache hit through admission without re-reading or buffering the calendar", async () => {
  __resetAnonEventCacheForTests();
  const fixture = gameRecoveryFixture();
  const upcoming = vi.fn(async () => []);
  const bindings = {
    ...env,
    APP_URL: "https://next.togetherweown.com",
    ADMIN_DB: fixture.db,
    DISCORD_EVENTS: { upcoming, lastReadFailed: () => false },
    CF_VERSION_METADATA: { tag: RELEASE },
  };
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected network request")));
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const guard = vi.spyOn(shared, "fetchPublicReadGuard").mockResolvedValue(null);
  const first = await siteApp.request("/events", {}, bindings);
  expect(first.status).toBe(200);
  const body = await first.text();
  expect(body).toContain("Chess fixture night");
  expect(fixture.queries.length).toBeGreaterThan(0);
  expect(upcoming).toHaveBeenCalledOnce();
  fixture.queries.length = 0;
  log.mockClear();

  let now = 100;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const clones = vi.spyOn(Response.prototype, "clone");
  const reads = vi.spyOn(Response.prototype, "text");
  guard.mockImplementationOnce(async () => {
    expect(log).not.toHaveBeenCalled();
    now = 112;
    return null;
  });
  const hit = await siteApp.request("/events", { headers: { "cf-ray": RAY } }, bindings);
  expect(hit.status).toBe(200);
  expect(hit.headers.get("x-request-id")).toBe(RAY);
  expect(hit.headers.get("cache-control")).toBe("public, max-age=60");
  expect(hit.headers.get("vary")).toBe("Cookie, X-Two-Island");
  expect(hit.headers.get("content-type")).toBe("text/html; charset=UTF-8");
  expect(clones).not.toHaveBeenCalled();
  expect(reads).not.toHaveBeenCalled();
  expect(await hit.text()).toBe(body);
  expect(guard).toHaveBeenCalledTimes(2);
  expect(fixture.queries).toEqual([]);
  expect(upcoming).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
  expect(log).toHaveBeenCalledOnce();
  expect(JSON.parse(log.mock.calls[0]![0])).toEqual({
    event: "http.request",
    request_id: RAY,
    method: "GET",
    route: "/events",
    status: 200,
    duration_ms: 12,
    colo: null,
    error_class: null,
    build_sha: RELEASE,
    release: RELEASE,
  });
});
