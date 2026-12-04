import { describe, expect, it, vi } from "vitest";
import { renderWithPrivacyCache } from "../src/privacy-edge-cache";
import { isPrivacyEdgeRender, renderPrivacyAtEdge } from "../src/privacy-edge-render";
import { isCleanPrivacyDocument } from "../src/privacy-edge-request";
import router from "../src/privacy-edge-router";

const origin = "https://togetherweown.com";
const url = `${origin}/privacy`;
const versionA = { id: "00000000-0000-0000-0000-000000000001" };
const versionB = { id: "00000000-0000-0000-0000-000000000002" };
const csp = "default-src 'self'; script-src 'self'; frame-ancestors 'none'";

function page(version = 13, headers?: HeadersInit): Response {
  const response = new Response(
    `<link rel="canonical" href="${url}"><p>Version ${version}, current policy</p>`,
    {
      headers: {
        "cache-control": "public, max-age=3600",
        "content-security-policy": csp,
        "content-type": "text/html; charset=UTF-8",
        vary: "Cookie",
        "x-content-type-options": "nosniff",
        "x-request-id": "aaaa000000000001",
        "x-sveltekit-page": "true",
        "x-two-renderer": "kit",
      },
    },
  );
  for (const [name, value] of new Headers(headers)) response.headers.set(name, value);
  return response;
}

function memoryCache() {
  const entries = new Map<string, Response>();
  return {
    match: vi.fn(async (key: Request) => entries.get(key.url)?.clone()),
    put: vi.fn(async (key: Request, response: Response) => {
      entries.set(key.url, new Response(await response.text(), response));
    }),
  };
}

describe("privacy edge options", () => {
  it("only sends clean anonymous HTML GETs to the named entrypoint", async () => {
    const bypasses = [
      new Request(`${url}?source=campaign`),
      new Request(`${url}?`),
      new Request(`${url}/`),
      new Request(`${origin}/%70rivacy`),
      new Request(`${origin}/privacy.md`),
      new Request(`${url}/__data.json`),
      new Request("https://other.example/privacy"),
      new Request(url, { method: "HEAD" }),
      ...Object.entries({
        accept: "application/json",
        authorization: "Bearer fixture",
        "cache-control": "no-cache",
        "cf-access-jwt-assertion": "fixture",
        cookie: "fixture=1",
        host: "other.example",
        "if-none-match": '"test"',
        range: "bytes=0-9",
        "sec-fetch-mode": "cors",
        "sec-gpc": "1",
        "sec-purpose": "prefetch",
        "x-sveltekit-invalidated": "1",
      }).map(([name, value]) => new Request(url, { headers: { [name]: value } })),
    ];
    const env = {
      APP_URL: origin,
      ORIGIN: { fetch: vi.fn(async () => new Response("origin")) } as unknown as Fetcher,
      PRIVACY: { fetch: vi.fn(async () => page()) } as unknown as Fetcher,
    };
    for (const request of bypasses) {
      expect(isCleanPrivacyDocument(request, origin), request.url).toBe(false);
      expect(await (await router.fetch(request, env)).text()).toBe("origin");
      expect(env.ORIGIN.fetch).toHaveBeenLastCalledWith(request);
    }
    expect(env.PRIVACY.fetch).not.toHaveBeenCalled();
    const clean = new Request(url, { headers: { accept: "text/html,*/*;q=0.8" } });
    expect(isCleanPrivacyDocument(clean, origin)).toBe(true);
    expect((await router.fetch(clean, env)).headers.get("x-two-renderer")).toBe("kit");
    expect(env.PRIVACY.fetch).toHaveBeenCalledOnce();
  });

  it("falls back to the original request when the app lacks the edge entrypoint", async () => {
    const request = new Request(url);
    const originResponse = new Response("origin");
    const fetch = vi.fn(async () => originResponse);
    const response = await router.fetch(request, {
      APP_URL: origin,
      ORIGIN: { fetch } as unknown as Fetcher,
      PRIVACY: {
        fetch: async () => {
          throw new Error("fixture app rollback");
        },
      } as unknown as Fetcher,
    });
    expect(response).toBe(originResponse);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(request);
  });

  it("scopes Kit rendering to the admitted Request and releases it after failure", async () => {
    const admitted = new Request(url);
    const other = new Request(url);
    await expect(
      renderPrivacyAtEdge(admitted, async () => {
        expect(isPrivacyEdgeRender(admitted)).toBe(true);
        expect(isPrivacyEdgeRender(other)).toBe(false);
        throw new Error("render failure");
      }),
    ).rejects.toThrow("render failure");
    expect(isPrivacyEdgeRender(admitted)).toBe(false);
  });
});

describe("privacy edge document cache", () => {
  it("preserves body and security headers through hits, policy replacement, and rollback", async () => {
    const cache = memoryCache();
    const pending: Promise<void>[] = [];
    const render = vi.fn(async (policy: number) => page(policy));
    const request = (ray: string) => new Request(url, { headers: { "cf-ray": ray } });
    const fetch = (metadata: typeof versionA, policy: number, ray: string) =>
      renderWithPrivacyCache(
        request(ray),
        metadata,
        (work) => pending.push(work),
        () => render(policy),
        async () => cache,
      );
    const miss = await fetch(versionA, 13, "aaaa000000000001");
    expect(miss.headers.get("x-two-privacy-cache")).toBe("miss");
    const original = await miss.text();
    await Promise.all(pending);
    const hit = await fetch(versionA, 13, "aaaa000000000002");
    expect(hit.headers.get("x-two-privacy-cache")).toBe("hit");
    expect(hit.headers.get("x-request-id")).toBe("aaaa000000000002");
    expect(hit.headers.get("cache-control")).toBe("private, no-store");
    expect(hit.headers.get("content-security-policy")).toBe(csp);
    expect(hit.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await hit.text()).toBe(original);
    expect(original).toContain(`href="${url}"`);

    const replacement = await fetch(versionB, 14, "aaaa000000000003");
    expect(replacement.headers.get("x-two-privacy-cache")).toBe("miss");
    expect(await replacement.text()).toContain("Version 14, current policy");
    await Promise.all(pending);
    const rollback = await fetch(versionA, 13, "aaaa000000000004");
    expect(await rollback.text()).toBe(original);
    expect(render.mock.calls).toEqual([[13], [14]]);
  });

  it.each<HeadersInit>([
    { "cache-control": "private, no-store" },
    { "content-security-policy": "script-src 'self' 'nonce-fixture'" },
    { "content-type": "application/json" },
    { "set-cookie": "fixture=1" },
    { vary: "Cookie, Sec-GPC" },
    { "x-sveltekit-page": "false" },
  ])("rejects unsafe response headers %o", async (headers) => {
    const cache = memoryCache();
    const response = await renderWithPrivacyCache(
      new Request(url),
      versionA,
      () => undefined,
      async () => page(13, headers),
      async () => cache,
    );
    expect(response.headers.get("x-two-privacy-cache")).toBeNull();
    expect(cache.put).not.toHaveBeenCalled();
  });

  it("renders if the platform cache is unavailable or the Worker version is missing", async () => {
    const open = vi.fn(async () => {
      throw new Error("cache unavailable");
    });
    for (const metadata of [undefined, versionA]) {
      const response = await renderWithPrivacyCache(
        new Request(url),
        metadata,
        () => undefined,
        async () => page(),
        open,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("x-two-privacy-cache")).toBeNull();
    }
    expect(open).toHaveBeenCalledOnce();
  });
});
