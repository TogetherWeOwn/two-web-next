import { afterEach, expect, it, vi } from "vitest";
import worker from "../edge/about-worker";
import { ABOUT_EDGE_DOCUMENT, ABOUT_EDGE_FILL } from "../src/about-edge-policy";

const APP_URL = "https://about.example.com";
const url = `${APP_URL}/about`;
const document = `<link rel="canonical" href="${url}"><h1>About Together We Own</h1>`;
const policy = {
  "content-security-policy": "default-src 'self'",
  "x-robots-tag": "noindex, nofollow",
  "x-sveltekit-page": "true",
  "x-two-renderer": "kit",
  "content-type": "text/html; charset=UTF-8",
  vary: "Cookie, Sec-Fetch-Dest",
  [ABOUT_EDGE_DOCUMENT]: "1",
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

it("keeps the document and policy on edge hits and retires keys on redeploy", async () => {
  const { env, fetch, origin, put } = fixture();
  const ray = "0123456789abcdef-CDG";
  const first = await fetch(
    new Request(url, { headers: { "cf-ray": ray, "x-viewer": "ignored" } }),
  );
  expect(first.headers.get("x-two-about-cache")).toBe("MISS");
  expect(first.headers.get("x-request-id")).toBe(ray);
  expect(await first.text()).toBe(document);
  const fill = origin.mock.calls[0]?.[0];
  expect(fill?.headers.get(ABOUT_EDGE_FILL)).toBe("1");
  expect(fill?.headers.has("x-viewer")).toBe(false);
  expect(put.mock.calls[0]?.[1].headers.get("cache-control")).toBe(
    "public, max-age=60, must-revalidate",
  );

  const hitRay = "fedcba9876543210-CDG";
  const hit = await fetch(new Request(url, { headers: { "cf-ray": hitRay } }));
  expect(await hit.text()).toBe(document);
  expect(hit.headers.get("x-two-about-cache")).toBe("HIT");
  expect(hit.headers.get("cache-control")).toBe("private, no-store");
  expect(hit.headers.get(ABOUT_EDGE_DOCUMENT)).toBeNull();
  expect(hit.headers.get("x-request-id")).toBe(hitRay);
  expect(hit.headers.get("content-security-policy")).toBe(policy["content-security-policy"]);
  expect(hit.headers.get("x-robots-tag")).toBe(policy["x-robots-tag"]);
  expect(origin).toHaveBeenCalledTimes(1);

  env.CF_VERSION_METADATA.id = "00000000-0000-0000-0000-000000000002";
  expect((await fetch()).headers.get("x-two-about-cache")).toBe("MISS");
  expect(origin).toHaveBeenCalledTimes(2);
});

it("passes through session, privacy and unsupported variants before touching the cache", async () => {
  const { fetch, match, origin, put } = fixture(
    () => new Response("Uncached origin response", { status: 404 }),
  );
  const variants = [
    new Request(url, { headers: { cookie: "__Host-two_session=fixture" } }),
    new Request(url, { headers: { "sec-gpc": "1" } }),
    new Request(url, { headers: { authorization: "Bearer fixture" } }),
    new Request(url, { headers: { host: "other.example.com" } }),
    new Request(url, { headers: { "if-none-match": '"fixture"' } }),
    new Request(url, { headers: { range: "bytes=0-9" } }),
    new Request(url, { headers: { "sec-fetch-dest": "empty" } }),
    new Request(url, { headers: { "sec-purpose": "prefetch" } }),
    new Request(url, { headers: { accept: "application/json" } }),
    new Request(url, { method: "HEAD" }),
    new Request(`${url}?source=fixture`),
    new Request(`${url}?`),
    new Request(`${url}/`),
    new Request(`${url}/__data.json`),
  ];
  for (const request of variants) {
    const response = await fetch(request);
    expect(response.headers.get("x-two-about-cache")).toBeNull();
    expect(origin).toHaveBeenLastCalledWith(request);
    expect(response).toBe(origin.mock.results.at(-1)?.value);
  }
  expect(match).not.toHaveBeenCalled();
  expect(put).not.toHaveBeenCalled();
});

it.each([
  { "set-cookie": "fixture=1" },
  { "x-robots-tag": "index, follow" },
  { vary: "Accept-Language" },
  { [ABOUT_EDGE_DOCUMENT]: "0" },
  { "content-security-policy": "script-src 'nonce-fixture'" },
])("serves the origin and skips storing an ineligible response with %j", async (headers) => {
  const originResponse = new Response(document, {
    headers: { ...policy, ...headers } as HeadersInit,
  });
  const { fetch, origin, put } = fixture(() => originResponse);
  const expectedHeaders = new Headers(originResponse.headers);
  expectedHeaders.delete(ABOUT_EDGE_DOCUMENT);
  const response = await fetch();
  expect(origin).toHaveBeenCalledOnce();
  expect(response.status).toBe(originResponse.status);
  expect([...response.headers]).toEqual([...expectedHeaders]);
  expect(await response.text()).toBe(document);
  expect(put).not.toHaveBeenCalled();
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
    { headers: { ...policy, vary: "Accept-Language" } },
  );
  match.mockResolvedValueOnce(badHit);
  const response = await fetch();
  expect(canceled).toBe(true);
  expect(response.headers.get("x-two-about-cache")).toBe("MISS");
  expect(await response.text()).toBe(document);
});
