// route-inventory: GET /api/public/events
// route-inventory: GET /api/public/events/:key
// route-inventory: GET /api/public/community
// route-inventory: GET /api/public/join
// route-inventory: GET /openapi.json
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dbFor } from "../src/admin/db";
import { readCounts } from "../src/counts";
import type { Env } from "../src/env";
import { fetchEventRead } from "../src/events/read-request";
import { getPublicApiEvent, listPublicApiEvents, type PublicApiEvent } from "../src/events/reads";
import { fetchPublicReadGuard } from "../src/events/routes-shared";
import { __resetApiPublicCacheForTests } from "../src/public-data/cache";
import { getOpenApiDocument } from "../src/public-data/openapi";
import { publicApiHandlers } from "../src/public-data/routes";
import { fetchAppPath } from "./helpers/fetch-app";
import { validatePublicSchema } from "./helpers/public-api-schema";

vi.mock("../src/admin/db", () => ({ dbFor: vi.fn() }));
vi.mock("../src/counts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/counts")>()),
  readCounts: vi.fn(),
}));
vi.mock("../src/events/reads", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/events/reads")>()),
  listPublicApiEvents: vi.fn(),
  getPublicApiEvent: vi.fn(),
}));
vi.mock("../src/events/routes-shared", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/events/routes-shared")>()),
  fetchPublicReadGuard: vi.fn(),
}));

const ORIGIN = "https://next.example.test";
const KEY = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const DETAIL = `/api/public/events/${KEY}`;
const API_PATHS = ["/api/public/events", DETAIL, "/api/public/community", "/api/public/join"];
const PATHS = [...API_PATHS, "/openapi.json"];
const env = {
  APP_URL: ORIGIN,
  DISCORD_INVITE_URL: "https://discord.gg/test-invite",
} as Env;
const row: PublicApiEvent = {
  id: 1,
  eventKey: KEY,
  title: "Fixture night",
  game: null,
  description: null,
  accessibilityNotes: null,
  startsAt: new Date("2099-11-04T20:00:00Z"),
  endsAt: new Date("2099-11-04T22:00:00Z"),
  timezone: "UTC",
  location: null,
  organizer_name: null,
  join_url: null,
  join_instructions: null,
  capacity: null,
  status: "published",
  discordEventId: null,
  syncRevision: 1,
  syncedRevision: 0,
  discordSyncFailedAt: null,
  discordSyncFailureCode: null,
  agentGrantId: null,
  proofMarker: null,
  agentVersion: 1,
  createdBy: null,
  rsvpOpen: true,
  recurrenceFrequency: null,
  recurrenceCount: null,
  recurrenceEndsOn: null,
  parentEventId: null,
  recurrenceIndex: null,
  createdAt: new Date("2099-01-01T00:00:00Z"),
  updatedAt: new Date("2099-01-01T00:00:00Z"),
  icsSequence: 0n,
  goingCount: 2,
  goingOccupancy: 3,
};

function request(path: string, method = "GET", headers: HeadersInit = {}, bindings = env) {
  return fetchAppPath(`${ORIGIN}${path}`, { method, headers }, bindings);
}

function noReads() {
  expect(dbFor).not.toHaveBeenCalled();
  expect(listPublicApiEvents).not.toHaveBeenCalled();
  expect(getPublicApiEvent).not.toHaveBeenCalled();
  expect(readCounts).not.toHaveBeenCalled();
}

function noCorsOrCookie(res: Response) {
  expect([...res.headers.keys()].filter((key) => key.startsWith("access-control-"))).toEqual([]);
  expect(res.headers.has("set-cookie")).toBe(false);
}

function denyAdmission() {
  vi.mocked(fetchPublicReadGuard).mockImplementation(
    async () => new Response("limited", { status: 429, headers: { "retry-after": "42" } }),
  );
}

// Capture the Worker bindings while the request-local environment is active.
const countBindings = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  __resetApiPublicCacheForTests();
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2099-01-01T00:00:00Z"));
  vi.mocked(fetchPublicReadGuard).mockResolvedValue(null);
  vi.mocked(dbFor).mockResolvedValue({} as NonNullable<Awaited<ReturnType<typeof dbFor>>>);
  vi.mocked(listPublicApiEvents).mockResolvedValue({ rows: [row], total: 1, page: 1 });
  vi.mocked(getPublicApiEvent).mockResolvedValue(row);
  vi.mocked(readCounts).mockImplementation(async (bindings) => {
    countBindings({ ...bindings });
    return {
      memberCount: 12,
      onlineCount: 4,
      ranks: [{ key: "regular", label: "Regular", memberCount: 7 }],
    };
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("Network is forbidden in public API characterization");
    }),
  );
});

afterEach(() => {
  __resetApiPublicCacheForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps the Fetch filter, conditional HEAD and correlated error contracts", async () => {
  const route = "/api/public/events";
  const url = `${ORIGIN}${route}?g%61me=Odd%FF+Game&game=Other&page=1`;
  const read = (req: Request) => fetchEventRead(req, env, route, KEY, publicApiHandlers.events);
  const get = await read(new Request(url));
  expect(get.status).toBe(200);
  expect(listPublicApiEvents).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
    game: "Odd%FF Game",
    limit: 20,
    offset: 0,
  });
  const headers = { "if-none-match": get.headers.get("etag")! };
  const head = await read(new Request(url, { method: "HEAD", headers }));
  expect(head.status).toBe(304);
  expect(await head.text()).toBe("");
  expect(listPublicApiEvents).toHaveBeenCalledOnce();
  const uncached = new Request(ORIGIN + route, { headers: { accept: "application/json" } });
  vi.mocked(dbFor)
    .mockResolvedValueOnce(null)
    .mockRejectedValueOnce(
      Object.assign(new Error("synthetic private message"), { code: "ECONNREFUSED" }),
    );
  const missing = await read(uncached);
  expect(await missing.json()).toMatchObject({ error: { code: "unavailable", request_id: KEY } });
  const outage = await read(uncached);
  expect(outage.status).toBe(503);
  expect(await outage.json()).toMatchObject({ error: "db_unavailable", request_id: KEY });
});

describe("mounted public API: namespace boundary controls", () => {
  it.each([
    "/api/publicity",
    "/api/publicity/",
    "/api/publicity/foo",
    "/api/public-ev",
    "/api/public2",
  ])("%s remains a branded HTML 404", async (path) => {
    const res = await request(path);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("text/html");
    const body = await res.text();
    expect(body).toMatch(/We cannot find that page|error-heading/);
    expect(() => JSON.parse(body)).toThrow();
    noReads();
  });

  it.each([200, 404])("keeps asset lookup outside the namespace (asset %i)", async (status) => {
    const fetch = vi.fn(
      async () => new Response(status === 200 ? "asset-canary" : null, { status }),
    );
    const bindings = { ...env, ASSETS: { fetch } } as Env;
    const miss = await request("/api/publicity", "GET", {}, bindings);
    expect(miss.status).toBe(404);
    expect(miss.headers.get("content-type")).toContain("text/html");
    expect(fetch).not.toHaveBeenCalled();
    const res = await request("/styles.css", "GET", {}, bindings);
    expect(res.status).toBe(status);
    expect(fetch).toHaveBeenCalledOnce();
    if (status === 200) expect(await res.text()).toContain("asset-canary");
    else expect(res.headers.get("content-type")).toContain("text/html");
    noReads();
  });

  it.each(["not-a-key!!!", "%00"])("keeps malformed event key %s inert", async (key) => {
    const res = await request(`/api/public/events/${key}`);
    expect(res.status).toBe(422);
    const raw = await res.text();
    expect(raw).not.toContain(key);
    const body = JSON.parse(raw);
    expect(body.error.code).toBe("invalid_request");
    expect(validatePublicSchema(body, "PublicDataError")).toEqual([]);
    noReads();
  });

  it("keeps the community route under a hostile query without reflection", async () => {
    const res = await request("/api/public/community?x=../etc/passwd");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.text()).not.toContain("etc/passwd");
  });
});

describe("mounted public API: methods and conditional HEAD", () => {
  it.each(PATHS)(
    "HEAD reaches the GET handler and shares its cached representation: %s",
    async (path) => {
      const head = await request(path, "HEAD");
      expect(head.status).toBe(200);
      expect(await head.text()).toBe("");
      const reads = [dbFor, listPublicApiEvents, getPublicApiEvent, readCounts];
      const coldCalls = reads.map((read) => vi.mocked(read).mock.calls.length);
      if (path === "/api/public/events" || path === DETAIL) {
        expect(dbFor).toHaveBeenCalledOnce();
        const reader = path === DETAIL ? getPublicApiEvent : listPublicApiEvents;
        expect(reader).toHaveBeenCalledOnce();
        expect(vi.mocked(fetchPublicReadGuard).mock.invocationCallOrder[0]).toBeLessThan(
          vi.mocked(dbFor).mock.invocationCallOrder[0]!,
        );
      } else if (path === "/api/public/community") {
        expect(readCounts).toHaveBeenCalledOnce();
        expect(countBindings).toHaveBeenCalledExactlyOnceWith(env);
        expect(vi.mocked(fetchPublicReadGuard).mock.invocationCallOrder[0]).toBeLessThan(
          vi.mocked(readCounts).mock.invocationCallOrder[0]!,
        );
      } else {
        noReads();
      }
      const get = await request(path);
      expect(get.status).toBe(200);
      for (const name of [
        "content-type",
        "cache-control",
        "etag",
        "content-security-policy",
        "vary",
      ]) {
        expect(head.headers.get(name), name).toBe(get.headers.get(name));
      }
      expect(head.headers.get("etag")).toMatch(/^"[^"]+"$/);
      expect(head.headers.get("cache-control")).toBe(
        path === "/openapi.json" ? "public, max-age=3600" : "public, max-age=60",
      );
      expect(get.headers.has("vary")).toBe(false);
      const body = await get.json();
      if (path === "/api/public/community") {
        expect(body).toEqual({
          member_count: 12,
          online_count: 4,
          ranks: [{ key: "regular", label: "Regular", member_count: 7 }],
        });
        expect(validatePublicSchema(body, "CommunitySnapshot")).toEqual([]);
      }
      for (const etag of [head.headers.get("etag")!, `W/${head.headers.get("etag")}`, "*"]) {
        const conditional = await request(path, "HEAD", { "if-none-match": etag });
        expect(conditional.status).toBe(304);
        expect(await conditional.text()).toBe("");
        expect(conditional.headers.get("etag")).toBe(head.headers.get("etag"));
        expect(conditional.headers.get("cache-control")).toBe(head.headers.get("cache-control"));
        expect(conditional.headers.get("content-security-policy")).toBe(
          head.headers.get("content-security-policy"),
        );
        expect(conditional.headers.get("x-request-id")).toBeTruthy();
        noCorsOrCookie(conditional);
      }
      expect(reads.map((read) => vi.mocked(read).mock.calls.length)).toEqual(coldCalls);
      if (path === "/openapi.json") expect(fetchPublicReadGuard).not.toHaveBeenCalled();
      else expect(fetchPublicReadGuard).toHaveBeenCalledTimes(5);
      noCorsOrCookie(head);
      noCorsOrCookie(get);
    },
  );

  it.each(PATHS)(
    "unsupported verbs reach the namespace fallback, not a public read: %s",
    async (path) => {
      for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
        const res = await request(path, method, { origin: ORIGIN });
        expect(res.status, method).toBe(404);
        expect(res.headers.get("cache-control")).toBe("no-store, private");
        expect(res.headers.has("allow")).toBe(false);
        if (path.startsWith("/api/public/")) {
          expect(res.headers.get("content-type")).toContain("application/json");
          expect(await res.json()).toEqual({
            error: {
              code: "not_found",
              message: "No such API path.",
              request_id: res.headers.get("x-request-id"),
              next: "Check the API path and retry.",
            },
          });
        } else {
          expect(res.headers.get("content-type")).toContain("text/html");
          expect(await res.text()).toContain("We cannot find that page");
        }
        noCorsOrCookie(res);
      }
      expect(fetchPublicReadGuard).not.toHaveBeenCalled();
      noReads();
    },
  );

  it.each(PATHS)("an untrusted unsafe verb stops at same-origin middleware: %s", async (path) => {
    const res = await request(path, "POST", { origin: "https://foreign.example.test" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: "cross_origin",
      request_id: res.headers.get("x-request-id"),
    });
    expect(fetchPublicReadGuard).not.toHaveBeenCalled();
    noReads();
  });
});

describe("mounted public API: admission precedes cache and validation", () => {
  it.each(API_PATHS)("denies GET and HEAD before a warm representation: %s", async (path) => {
    expect((await request(path)).status).toBe(200);
    vi.clearAllMocks();
    denyAdmission();
    for (const method of ["GET", "HEAD"]) {
      const res = await request(path, method);
      expect(res.status).toBe(429);
      expect(res.headers.get("retry-after")).toBe("42");
      expect(res.headers.get("cache-control")).toBe("no-store, private");
      expect(res.headers.has("etag")).toBe(false);
      if (method === "HEAD") expect(await res.text()).toBe("");
      else {
        const body = await res.json();
        expect(body).toMatchObject({ error: { request_id: res.headers.get("x-request-id") } });
        expect(validatePublicSchema(body, "PublicDataError")).toEqual([]);
      }
      noCorsOrCookie(res);
    }
    expect(fetchPublicReadGuard).toHaveBeenCalledTimes(2);
    noReads();
  });

  it.each(["/api/public/events/not-a-key", "/api/public/events?game="])(
    "denies before input validation: %s",
    async (path) => {
      denyAdmission();
      for (const method of ["GET", "HEAD"]) {
        const res = await request(path, method);
        expect(res.status).toBe(429);
        expect(res.headers.get("retry-after")).toBe("42");
      }
      expect(fetchPublicReadGuard).toHaveBeenCalledTimes(2);
      noReads();
    },
  );
});

describe("mounted public API: literal paths and decoded event keys", () => {
  it.each(PATHS)("does not redirect or admit a trailing slash: %s/", async (path) => {
    for (const method of ["GET", "HEAD"]) {
      const res = await request(`${path}/`, method);
      expect(res.status).toBe(404);
      expect(res.headers.has("location")).toBe(false);
      expect(res.headers.get("cache-control")).toBe("no-store, private");
      if (method === "HEAD") expect(await res.text()).toBe("");
      else if (path.startsWith("/api/public/")) {
        expect(res.headers.get("content-type")).toContain("application/json");
        expect(await res.json()).toEqual({
          error: {
            code: "not_found",
            message: "No such API path.",
            request_id: res.headers.get("x-request-id"),
            next: "Check the API path and retry.",
          },
        });
      } else expect(await res.text()).toContain("We cannot find that page");
    }
    expect(fetchPublicReadGuard).not.toHaveBeenCalled();
    noReads();
  });

  it("decodes an encoded ULID segment before the detail reader, without a redirect", async () => {
    const res = await request(`/api/public/events/%30${KEY.slice(1)}`);
    expect(res.status).toBe(200);
    expect(res.headers.has("location")).toBe(false);
    expect(getPublicApiEvent).toHaveBeenCalledExactlyOnceWith(expect.anything(), KEY);
    expect(await res.json()).toMatchObject({ event_key: KEY });
  });

  it.each([KEY.toLowerCase(), "%2F", "%ZZ", "%E0%A4%A"])(
    "refuses a decoded invalid key without reflecting it: %s",
    async (key) => {
      const res = await request(`/api/public/events/${key}`);
      expect(res.status).toBe(422);
      expect(res.headers.get("cache-control")).toBe("no-store, private");
      const body = await res.json();
      expect(body).toEqual({
        error: {
          code: "invalid_request",
          message: "That event key is not valid.",
          request_id: res.headers.get("x-request-id"),
          next: "Fix the request and retry.",
        },
      });
      expect(validatePublicSchema(body, "PublicDataError")).toEqual([]);
      expect(fetchPublicReadGuard).toHaveBeenCalledOnce();
      noReads();
    },
  );

  it("keeps a missing detail uncacheable on GET and bodyless on HEAD", async () => {
    vi.mocked(getPublicApiEvent).mockResolvedValue(null);
    for (const method of ["GET", "HEAD"]) {
      const res = await request(DETAIL, method);
      expect(res.status).toBe(404);
      expect(res.headers.get("cache-control")).toBe("no-store, private");
      expect(res.headers.has("etag")).toBe(false);
      if (method === "HEAD") expect(await res.text()).toBe("");
      else {
        const body = await res.json();
        expect(body).toMatchObject({ error: { code: "not_found" } });
        expect(validatePublicSchema(body, "PublicDataError")).toEqual([]);
      }
    }
    expect(getPublicApiEvent).toHaveBeenCalledTimes(2);
  });

  it("retains staging robots and security headers on OpenAPI HEAD/304 without admission", async () => {
    const staging = { ...env, APP_URL: "https://staging.example.test", APP_ENV: "staging" };
    const get = await fetchAppPath(`${staging.APP_URL}/openapi.json`, {}, staging);
    const head = await fetchAppPath(
      `${staging.APP_URL}/openapi.json`,
      {
        method: "HEAD",
        headers: { "if-none-match": get.headers.get("etag")! },
      },
      staging,
    );
    expect(get.status).toBe(200);
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(
      new TextEncoder().encode(JSON.stringify(getOpenApiDocument(staging.APP_URL))),
    );
    expect(head.status).toBe(304);
    expect(head.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(head.headers.get("content-security-policy")).toBe(
      get.headers.get("content-security-policy"),
    );
    expect(await head.text()).toBe("");
    expect(fetchPublicReadGuard).not.toHaveBeenCalled();
    noReads();
  });
});
