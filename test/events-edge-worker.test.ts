import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../edge/events-worker";
import { EVENTS_EDGE_EXPIRY, EVENTS_EDGE_TTL_MS } from "../src/events/edge-cache-policy";

const APP_URL = "https://togetherweown.com";
const URL = `${APP_URL}/events`;
const epoch = 1_800_000_000_000;
const version = "403e6592-3793-47e1-a17d-dc806c953479";
const firstRay = "aaaaaaaaaaaaaaaa-AMS";
const secondRay = "bbbbbbbbbbbbbbbb-AMS";

function documentResponse(
  body = "<!doctype html><title>Events</title>",
  headers?: HeadersInit,
  status = 200,
): Response {
  const actual = new Headers({
    [EVENTS_EDGE_EXPIRY]: String(epoch + EVENTS_EDGE_TTL_MS),
    "cache-control": "private, no-store",
    "content-type": "text/html; charset=UTF-8",
    "content-security-policy": "default-src 'self'",
    vary: "Cookie, X-Two-Island, Sec-Purpose",
    "x-request-id": firstRay,
    "x-two-renderer": "kit",
  });
  new Headers(headers).forEach((value, name) => actual.set(name, value));
  return new Response(body, { status, headers: actual });
}

function fixture() {
  vi.spyOn(Date, "now").mockReturnValue(epoch);
  const entries = new Map<string, Response>();
  const cache = {
    match: vi.fn(async (key: Request) => entries.get(key.url)?.clone()),
    put: vi.fn(async (key: Request, response: Response) => {
      entries.set(key.url, response);
    }),
  };
  vi.stubGlobal("caches", { open: vi.fn(async () => cache) });
  const originFetch = vi.fn(async (_request: Request) => documentResponse());
  const env = {
    APP_URL,
    CACHE_ENABLED: "true",
    CF_VERSION_METADATA: { id: version },
    ORIGIN: { fetch: originFetch } as unknown as Fetcher,
  };
  const writes: Promise<unknown>[] = [];
  const ctx = { waitUntil: (write: Promise<unknown>) => writes.push(write) } as ExecutionContext;
  const fetch = (request = new Request(URL)) => worker.fetch(request, env, ctx);
  return { cache, env, originFetch, writes, fetch };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("events Worker Cache API", () => {
  it("serves warm HTML without an origin call and refreshes the request reference", async () => {
    const { cache, originFetch, fetch, writes } = fixture();
    const miss = await fetch(new Request(URL, { headers: { "cf-ray": firstRay } }));
    await Promise.all(writes);
    expect(miss.headers.get("x-two-events-cache")).toBe("MISS");
    const hit = await fetch(new Request(URL, { headers: { "cf-ray": secondRay } }));
    expect(hit.headers.get("x-two-events-cache")).toBe("HIT");
    expect(hit.headers.get("x-request-id")).toBe(secondRay);
    expect(hit.headers.get("cache-control")).toBe("private, no-store");
    expect(hit.headers.get("content-security-policy")).toBe("default-src 'self'");
    expect(hit.headers.has(EVENTS_EDGE_EXPIRY)).toBe(false);
    expect(await hit.text()).toBe(await miss.text());
    expect(originFetch).toHaveBeenCalledTimes(1);
    expect(cache.put.mock.calls[0]?.[0].headers.has("cf-ray")).toBe(false);
    expect(cache.put.mock.calls[0]?.[1].headers.has("x-request-id")).toBe(false);
  });

  it.each([
    ["session cookie", URL, { headers: { cookie: "session=fixture" } }],
    ["empty cookie", URL, { headers: { cookie: "" } }],
    ["authorization", URL, { headers: { authorization: "Bearer fixture" } }],
    ["fragment", URL, { headers: { "x-two-island": "events-calendar" } }],
    ["query", `${URL}?view=month`, {}],
    ["trailing slash", `${URL}/`, {}],
    ["path alias", `${URL}/__data.json`, {}],
    ["wrong host", "https://alt.example/events", {}],
    ["method", URL, { method: "HEAD" }],
    ["conditional", URL, { headers: { "if-none-match": '"abc"' } }],
    ["reload", URL, { headers: { "cache-control": "no-cache" } }],
    ["range", URL, { headers: { range: "bytes=0-8" } }],
    ["prefetch", URL, { headers: { "sec-purpose": "prefetch" } }],
    ["fetch-only", URL, { headers: { "sec-fetch-dest": "empty" } }],
  ] satisfies [string, string, RequestInit][])(
    "bypasses a warm entry for %s",
    async (_, url, init) => {
      const { cache, fetch, originFetch, writes } = fixture();
      await fetch();
      await Promise.all(writes);
      const request = new Request(url, init);
      const privateResponse = new Response("Origin response", {
        headers: { "set-cookie": "notice=1; Path=/; Secure" },
      });
      originFetch.mockResolvedValueOnce(privateResponse);
      expect(await fetch(request)).toBe(privateResponse);
      expect(originFetch).toHaveBeenLastCalledWith(request);
      expect(cache.match).toHaveBeenCalledTimes(1);
      expect(cache.put).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    [{ "set-cookie": "notice=1; Path=/; Secure" }, 200],
    [{ vary: "*" }, 200],
    [{ vary: "Accept-Language" }, 200],
    [{ "x-two-renderer": "hono" }, 200],
    [{ "content-type": "application/json" }, 200],
    [{ "content-encoding": "br" }, 200],
    [{ [EVENTS_EDGE_EXPIRY]: "0" }, 200],
    [{ [EVENTS_EDGE_EXPIRY]: String(epoch + EVENTS_EDGE_TTL_MS + 1) }, 200],
    [{}, 429],
    [{}, 503],
  ] satisfies [HeadersInit, number][])(
    "refuses to store ineligible origin responses (%j, %i)",
    async (headers, status) => {
      const { cache, fetch, originFetch } = fixture();
      const origin = documentResponse("Origin response", headers, status);
      originFetch.mockResolvedValueOnce(origin);
      expect(await fetch()).toBe(origin);
      expect(cache.put).not.toHaveBeenCalled();
    },
  );

  it("inherits the origin deadline and rejects expired entries even if storage returns them", async () => {
    const { cache, fetch, originFetch, writes } = fixture();
    vi.mocked(Date.now).mockReturnValue(epoch + 59_000);
    await fetch();
    await Promise.all(writes);
    expect(cache.put.mock.calls[0]?.[1].headers.get("cache-control")).toBe(
      "public, max-age=1, must-revalidate",
    );
    vi.mocked(Date.now).mockReturnValue(epoch + 60_000);
    const next = new Response("Fresh origin");
    originFetch.mockResolvedValueOnce(next);
    expect(await fetch()).toBe(next);
    expect(cache.put).toHaveBeenCalledTimes(1);
  });

  it("isolates cache entries between Worker versions and can bypass the cache on rollback", async () => {
    const { cache, env, fetch, writes } = fixture();
    await fetch();
    await Promise.all(writes);
    env.CF_VERSION_METADATA.id = "45de4254-0000-0000-0000-000000000000";
    expect((await fetch()).headers.get("x-two-events-cache")).toBe("MISS");
    env.CACHE_ENABLED = "false";
    expect((await fetch()).headers.has("x-two-events-cache")).toBe(false);
    expect(cache.match).toHaveBeenCalledTimes(2);
  });
});
