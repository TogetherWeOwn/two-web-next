import { afterEach, expect, it, vi } from "vitest";
import worker from "../edge/deals-worker";
import {
  DEALS_EDGE_DOCUMENT,
  DEALS_EDGE_FILL,
  dealsEdgeDocumentTtl,
  dealsEdgeTtlSeconds,
  isDealsEdgeRequest,
} from "../src/deals-edge-policy";

const APP_URL = "https://deals.example.com";
const url = `${APP_URL}/deals`;
const storeUrl = `${url}?store=steam`;
const document = `<link rel="canonical" href="${url}"><h1>Game deals</h1>`;
const policy = {
  "content-security-policy": "default-src 'self'",
  "x-robots-tag": "noindex, nofollow",
  "x-sveltekit-page": "true",
  "x-two-renderer": "kit",
  "content-type": "text/html; charset=UTF-8",
  vary: "Cookie, Sec-Fetch-Dest",
  [DEALS_EDGE_DOCUMENT]: "60",
};

function fixture(reply = () => new Response(document, { headers: policy })) {
  const entries = new Map<string, Response>();
  const match = vi.fn(async (key: Request) => entries.get(key.url)?.clone());
  const put = vi.fn(async (key: Request, response: Response) => {
    entries.set(key.url, response);
  });
  vi.stubGlobal("caches", { open: async () => ({ match, put }) });
  const work: Promise<unknown>[] = [];
  const origin = vi.fn((_request: Request) => reply());
  const env = {
    APP_URL,
    ORIGIN: { fetch: origin } as unknown as Fetcher,
    CF_VERSION_METADATA: { id: "00000000-0000-0000-0000-000000000001" },
  };
  const fetch = async (request = new Request(url)) => {
    const response = await worker.fetch(request, env, {
      waitUntil: (promise) => work.push(promise),
    });
    await Promise.all(work.splice(0));
    return response;
  };
  return { env, fetch, match, origin, put };
}

afterEach(() => vi.unstubAllGlobals());

it("stores the hub and each store page separately and serves identical documents on hits", async () => {
  const { env, fetch, origin, put } = fixture();
  for (const target of [url, storeUrl]) {
    const ray = "0123456789abcdef-CDG";
    const first = await fetch(new Request(target, { headers: { "cf-ray": ray } }));
    expect(first.headers.get("x-two-deals-cache")).toBe("MISS");
    expect(first.headers.get("x-request-id")).toBe(ray);
    expect(await first.text()).toBe(document);
    const hit = await fetch(new Request(target));
    expect(hit.headers.get("x-two-deals-cache")).toBe("HIT");
    expect(hit.headers.get("cache-control")).toBe("private, no-store");
    expect(hit.headers.get(DEALS_EDGE_DOCUMENT)).toBeNull();
    expect(await hit.text()).toBe(document);
  }
  expect(origin).toHaveBeenCalledTimes(2);
  const fill = origin.mock.calls[0]?.[0];
  expect(fill?.headers.get(DEALS_EDGE_FILL)).toBe("1");
  expect(put.mock.calls.map(([key]) => key.url)).toEqual([
    `${url}?__two_edge=00000000-0000-0000-0000-000000000001`,
    `${storeUrl}&__two_edge=00000000-0000-0000-0000-000000000001`,
  ]);
  expect(put.mock.calls[0]?.[1].headers.get("cache-control")).toBe(
    "public, max-age=60, must-revalidate",
  );

  env.CF_VERSION_METADATA.id = "00000000-0000-0000-0000-000000000002";
  expect((await fetch()).headers.get("x-two-deals-cache")).toBe("MISS");
  expect(origin).toHaveBeenCalledTimes(3);
});

it("matches the uncached origin document in body and headers", async () => {
  const { fetch } = fixture();
  const edgeOnly = ["x-two-deals-cache", "x-request-id", "cache-control", DEALS_EDGE_DOCUMENT];
  const comparable = (response: Response) =>
    [...response.headers].filter(([name]) => !edgeOnly.includes(name));
  const bypass = await fetch(new Request(url, { headers: { cookie: "a=b" } }));
  const miss = await fetch();
  const hit = await fetch();
  expect(comparable(miss)).toEqual(comparable(hit));
  expect(comparable(hit)).toEqual(comparable(bypass));
  expect(await hit.text()).toBe(await bypass.text());
});

it("honors a shorter origin TTL and refuses unusable grants", async () => {
  const grants = { "7": 7, "61": 60, "0": 0, NaN: 0, "-5": 0, "": 0 };
  for (const [grant, ttl] of Object.entries(grants)) {
    const { fetch, put } = fixture(
      () => new Response(document, { headers: { ...policy, [DEALS_EDGE_DOCUMENT]: grant } }),
    );
    await fetch();
    expect(put.mock.calls[0]?.[1].headers.get("cache-control") ?? null).toBe(
      ttl ? `public, max-age=${ttl}, must-revalidate` : null,
    );
  }
});

it("passes through session, privacy, filtered and non-document requests before touching the cache", async () => {
  const { fetch, match, origin, put } = fixture(
    () => new Response("Uncached origin response", { status: 404 }),
  );
  const variants = [
    new Request(url, { headers: { cookie: "__Host-two_session=fixture" } }),
    new Request(url, { headers: { "sec-gpc": "1" } }),
    new Request(url, { headers: { host: "other.example.com" } }),
    new Request(url, { headers: { range: "bytes=0-9" } }),
    new Request(url, { headers: { "sec-fetch-dest": "empty" } }),
    new Request(url, { headers: { "sec-purpose": "prefetch" } }),
    new Request(url, { headers: { accept: "application/json" } }),
    new Request(url, { method: "HEAD" }),
    new Request(`${url}?price=free`),
    new Request(`${url}?out=offer-1&source=hub`),
    new Request(`${url}?view=games`),
    new Request(`${url}?store=steam&price=free`),
    new Request(`${url}?store=steam&store=humble`),
    new Request(`${url}?store=Steam`),
    new Request(`${url}?source=fixture`),
    new Request(`${url}/`),
    new Request(`${url}/__data.json`),
  ];
  for (const request of variants) {
    const response = await fetch(request);
    expect(response.headers.get("x-two-deals-cache")).toBeNull();
    expect(origin).toHaveBeenLastCalledWith(request);
    expect(response).toBe(origin.mock.results.at(-1)?.value);
  }
  expect(match).not.toHaveBeenCalled();
  expect(put).not.toHaveBeenCalled();
});

it.each<Record<string, string>>([
  { "set-cookie": "fixture=1" },
  { location: "https://store.example.com/offer" },
  { "x-robots-tag": "index, follow" },
  { vary: "Accept-Language" },
  { [DEALS_EDGE_DOCUMENT]: "0" },
  { "content-security-policy": "script-src 'nonce-fixture'" },
])("serves the origin and skips storing an ineligible response with %j", async (headers) => {
  const originResponse = new Response(document, {
    headers: { ...policy, ...headers },
  });
  const { fetch, origin, put } = fixture(() => originResponse);
  const expectedHeaders = new Headers(originResponse.headers);
  expectedHeaders.delete(DEALS_EDGE_DOCUMENT);
  const response = await fetch();
  expect(origin).toHaveBeenCalledOnce();
  expect(response.status).toBe(originResponse.status);
  expect([...response.headers]).toEqual([...expectedHeaders]);
  expect(await response.text()).toBe(document);
  expect(put).not.toHaveBeenCalled();
});

it("grants an origin TTL only to the edge fill and never past the soonest offer expiry", () => {
  const now = Date.parse("2026-12-05T12:00:00Z");
  const at = (seconds: number) => ({ validUntil: new Date(now + seconds * 1000).toISOString() });
  expect(dealsEdgeTtlSeconds([], now)).toBe(60);
  expect(dealsEdgeTtlSeconds([at(3600), at(25.9)], now)).toBe(24);
  expect(dealsEdgeTtlSeconds([at(3600), at(1.5)], now)).toBe(0);
  expect(dealsEdgeTtlSeconds([{ validUntil: "not a date" }], now)).toBe(0);
  const claim = (seconds: number) => ({ ...at(3600), discountUntil: at(seconds).validUntil });
  expect(dealsEdgeTtlSeconds([at(3600), claim(25.9)], now)).toBe(24);
  expect(dealsEdgeTtlSeconds([claim(1.5)], now)).toBe(0);
  expect(dealsEdgeTtlSeconds([claim(3600)], now)).toBe(60);
  expect(dealsEdgeTtlSeconds([{ ...claim(3600), ...at(25.9) }], now)).toBe(24);

  const fill = (target: string, headers: HeadersInit = {}) =>
    new Request(target, { headers: { [DEALS_EDGE_FILL]: "1", ...headers } });
  const farFuture = [{ validUntil: "2999-01-01T00:00:00Z" }];
  expect(dealsEdgeDocumentTtl(fill(url), APP_URL, farFuture)).toBe("60");
  expect(dealsEdgeDocumentTtl(fill(storeUrl), APP_URL, farFuture)).toBe("60");
  expect(dealsEdgeDocumentTtl(new Request(url), APP_URL, farFuture)).toBeNull();
  expect(dealsEdgeDocumentTtl(fill(`${url}?price=free`), APP_URL, farFuture)).toBeNull();
  expect(isDealsEdgeRequest(new Request(`${APP_URL}/deals-other`), APP_URL)).toBe(false);
});

it("catches a rejecting body.cancel on an ineligible cached hit without rejecting waitUntil", async () => {
  const { fetch, match } = fixture();
  let canceled = false;
  const badHit = new Response(
    new ReadableStream({
      cancel() {
        canceled = true;
        return Promise.reject(new Error("synthetic cancel failure"));
      },
    }),
    { headers: { ...policy, [DEALS_EDGE_DOCUMENT]: "0" } },
  );
  match.mockResolvedValueOnce(badHit);
  const response = await fetch();
  expect(canceled).toBe(true);
  expect(response.headers.get("x-two-deals-cache")).toBe("MISS");
  expect(await response.text()).toBe(document);
});
