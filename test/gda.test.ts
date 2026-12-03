import { afterEach, describe, expect, it, vi } from "vitest";
import { type GdaGame, gdaClient } from "../src/games/gda";

const KEY = "gda_test_abcdefghijklmnop_fixturesecret";
const env = { GDA_ENABLED: "true", GDA_API_URL: "https://gda.example", GDA_API_KEY: KEY };
const meta = { first_release_date: 1600300800, genres: ["Rogue", "Action"], platforms: ["PC"] };
const game: GdaGame = {
  id: "game-1",
  slug: "game-0b7c",
  external_ids: { igdb: ["113112"] },
  display: { name: "Hades", metadata: meta },
};
const json = (body: unknown, cacheControl = "no-store") =>
  Response.json(body, { headers: { "cache-control": cacheControl } });

function memoryCache() {
  const entries = new Map<string, string>();
  const match = async (key: RequestInfo | URL) =>
    entries.has(String(key)) ? new Response(entries.get(String(key))) : undefined;
  const put = async (key: RequestInfo | URL, value: Response) => {
    entries.set(String(key), await value.text());
  };
  return { entries, match, put };
}

afterEach(() => vi.restoreAllMocks());

describe("Game Data API client", () => {
  it("stays off without the exact flag, a key or an https URL", () => {
    for (const partial of [
      { ...env, GDA_ENABLED: "1" },
      { ...env, GDA_API_KEY: undefined },
      { ...env, GDA_API_URL: "http://gda.example" },
      { ...env, GDA_API_URL: "not a url" },
    ]) {
      expect(gdaClient(partial, { fetcher: vi.fn(), cache: null })).toBeNull();
    }
  });

  it("looks up by IGDB id with the bearer key and caches only what GDA allows", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ data: game }))
      .mockResolvedValueOnce(json({ data: game }, "public, max-age=60"));
    const cache = memoryCache();
    const client = gdaClient(env, { fetcher, cache });
    expect(await client?.gameByIgdbId(113112)).toEqual({ ok: true, data: game, cached: false });
    expect(cache.entries.size).toBe(0);
    expect(await client?.gameByIgdbId(113112)).toEqual({ ok: true, data: game, cached: false });
    expect(await client?.gameByIgdbId(113112)).toEqual({ ok: true, data: game, cached: true });
    expect(fetcher).toHaveBeenCalledTimes(2);
    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect(url).toBe("https://gda.example/v1/games/external/igdb/113112?view=display");
    expect(init).toMatchObject({ redirect: "manual", headers: { authorization: `Bearer ${KEY}` } });
    expect([...cache.entries.keys()].join()).not.toContain(KEY);
  });

  it("maps failures to fixed labels without throwing or leaking the key", async () => {
    const timeout = Object.assign(new Error(`timed out ${KEY}`), { name: "TimeoutError" });
    const malformed = { ...game, display: { name: "Hades", metadata: { genres: "Action" } } };
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 307, headers: { location: "/x" } }))
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockRejectedValueOnce(timeout)
      .mockRejectedValueOnce(new TypeError(KEY))
      .mockResolvedValueOnce(json({ data: malformed }))
      .mockResolvedValueOnce(new Response("x".repeat(300 * 1024)));
    const client = gdaClient(env, { fetcher, cache: null });
    const results = [];
    for (let i = 0; i < 7; i++) results.push(await client?.gameByIgdbId(113112));
    const reasons = results.map((result) => (result?.ok ? "ok" : result?.reason)).join();
    expect(reasons).toBe("moved,limited,unauthorized,timeout,network,invalid,invalid");
    expect(JSON.stringify(results)).not.toContain(KEY);
    expect(await client?.steamPrices("0x1", "us")).toEqual({ ok: false, reason: "invalid" });
    expect(fetcher).toHaveBeenCalledTimes(7);
  });

  it("times out a body that stalls after the headers", async () => {
    const fetcher: typeof fetch = async (_url, init) =>
      new Response(
        new ReadableStream({
          start: (stream) =>
            init?.signal?.addEventListener("abort", () => stream.error(init.signal?.reason)),
        }),
      );
    const client = gdaClient(env, { fetcher, cache: null, timeoutMs: 20 });
    expect(await client?.steamPrices("1145360", "us")).toEqual({ ok: false, reason: "timeout" });
    const prices = {
      store: "steam",
      productId: "1",
      prices: [{ region: "us", status: "stale", price: null }],
    };
    const priced = gdaClient(env, { fetcher: async () => json(prices), cache: null });
    expect(await priced?.steamPrices("1", "us")).toEqual({ ok: true, data: prices, cached: false });
  });
});
