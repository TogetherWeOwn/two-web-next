import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../edge/content-worker";
import { CONTENT_EDGE_STATUS } from "../src/content-edge";

const APP_URL = "https://togetherweown.com";
const version = "00000000-0000-0000-0000-000000000001";

// Hono serves both pages in production today; Kit adds its renderer headers.
function document(extra: Record<string, string> = {}) {
  return new Response(`<link rel="canonical" href="${APP_URL}/faq"><main>Fixture</main>`, {
    headers: {
      "cache-control": "public, max-age=3600",
      "content-security-policy": "default-src 'self'; script-src 'self'",
      "content-type": "text/html; charset=UTF-8",
      "server-timing": "render;dur=1",
      "x-request-id": "1111111111111111",
      ...extra,
    },
  });
}

function fixture(reply: () => Response = () => document()) {
  const entries = new Map<string, Response>();
  const put = vi.fn(
    async (key: Request, response: Response) => void entries.set(key.url, response),
  );
  const match = async (key: Request) => entries.get(key.url)?.clone();
  vi.stubGlobal("caches", { open: async () => ({ match, put }) });
  const origin = vi.fn(async (_request: Request) => reply());
  const env = {
    APP_URL,
    ORIGIN: { fetch: origin } as unknown as Fetcher,
    CF_VERSION_METADATA: { id: version },
  };
  const work: Promise<unknown>[] = [];
  const fetch = async (request: Request) => {
    const response = await worker.fetch(request, env, { waitUntil: (p) => work.push(p) });
    await Promise.all(work.splice(0));
    return response;
  };
  return { entries, env, fetch, origin, put };
}

const navigation = (path: string, ray = "1111111111111111") =>
  new Request(APP_URL + path, {
    headers: { accept: "text/html", "sec-fetch-mode": "navigate", "cf-ray": ray },
  });

afterEach(() => vi.unstubAllGlobals());

describe("FAQ and Rules edge delivery", () => {
  it("passes credentials, privacy signals and document variants to the apex untouched", async () => {
    const { fetch, origin, put } = fixture();
    for (const [path, init] of [
      ["/faq?", {}],
      ["/rules?x=1", {}],
      ["/rules/", {}],
      ["/%66aq", {}],
      ["/about", {}],
      ["/privacy", {}],
      ["/rules.md", {}],
      ["/faq/__data.json", {}],
      ["/rules", { method: "HEAD" }],
      ["/faq", { headers: { host: "evil.example" } }],
      ...Object.entries({
        authorization: "Bearer fixture",
        cookie: "fixture=1",
        "sec-gpc": "1",
        "sec-purpose": "prefetch",
        "sec-fetch-mode": "cors",
        "sec-fetch-dest": "iframe",
        accept: "application/json",
        "if-none-match": '"fixture"',
        range: "bytes=0-9",
        "x-two-island": "1",
        "cloudflare-workers-version-overrides": "fixture",
      }).map(([name, value]) => ["/faq", { headers: { [name]: value } }]),
    ] as Array<[string, RequestInit]>) {
      const request = new Request(APP_URL + path, init);
      const response = await fetch(request);
      expect(origin).toHaveBeenLastCalledWith(request);
      expect(response.headers.has(CONTENT_EDGE_STATUS)).toBe(false);
    }
    expect(put).not.toHaveBeenCalled();
  });

  it.each([
    ["Hono", {}],
    ["Kit", { vary: "Cookie", "x-sveltekit-page": "true", "x-two-renderer": "kit" }],
  ])("serves identical %s documents on hits and isolates routes and versions", async (_, extra) => {
    const { env, fetch, origin } = fixture(() => document(extra));
    const miss = await fetch(navigation("/faq"));
    const hit = await fetch(navigation("/faq", "2222222222222222"));
    expect(origin).toHaveBeenCalledOnce();
    const fill = origin.mock.calls[0]?.[0];
    expect([...(fill?.headers ?? [])]).toEqual([
      ["accept", "text/html"],
      ["sec-fetch-dest", "document"],
      ["sec-fetch-mode", "navigate"],
    ]);
    expect(miss.headers.get(CONTENT_EDGE_STATUS)).toBe("miss");
    expect(hit.headers.get(CONTENT_EDGE_STATUS)).toBe("hit");
    expect(hit.headers.get("x-request-id")).toBe("2222222222222222");
    const shared = (response: Response) =>
      [...response.headers].filter(
        ([name]) => ![CONTENT_EDGE_STATUS, "x-request-id"].includes(name),
      );
    expect(shared(hit)).toEqual(shared(miss));
    expect(hit.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(miss.headers.has("server-timing")).toBe(false);
    expect(await hit.text()).toBe(await miss.text());
    expect((await fetch(navigation("/rules"))).headers.get(CONTENT_EDGE_STATUS)).toBe("miss");
    env.CF_VERSION_METADATA.id = "00000000-0000-0000-0000-000000000002";
    expect((await fetch(navigation("/faq"))).headers.get(CONTENT_EDGE_STATUS)).toBe("miss");
  });

  it.each<Record<string, string>>([
    { "cache-control": "private, no-store" },
    { vary: "Cookie, X-Two-Island, Sec-Fetch-Dest" },
    { "set-cookie": "fixture=1" },
    { "content-security-policy": "script-src 'self' 'nonce-abc'" },
    { location: "/rules" },
  ])("returns but never stores the render %#", async (extra) => {
    const page = document(extra);
    const { fetch, put } = fixture(() => page);
    expect(await fetch(navigation("/faq"))).toBe(page);
    expect(put).not.toHaveBeenCalled();
  });

  it("re-renders over a stored entry that no longer qualifies and skips without a version", async () => {
    const { entries, env, fetch, origin } = fixture();
    entries.set(`${APP_URL}/faq?__two_edge=${version}`, document({ vary: "*" }));
    expect((await fetch(navigation("/faq"))).headers.get(CONTENT_EDGE_STATUS)).toBe("miss");
    env.CF_VERSION_METADATA.id = "";
    const request = navigation("/rules");
    expect((await fetch(request)).headers.has(CONTENT_EDGE_STATUS)).toBe(false);
    expect(origin).toHaveBeenLastCalledWith(request);
  });

  it("falls back to an uncached render when the cache is unavailable", async () => {
    const { fetch, origin } = fixture();
    vi.stubGlobal("caches", {
      open: async () => {
        throw new Error("cache down");
      },
    });
    const response = await fetch(navigation("/faq"));
    expect(response.headers.get(CONTENT_EDGE_STATUS)).toBe("miss");
    expect(origin).toHaveBeenCalledOnce();
  });
});
