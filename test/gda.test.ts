import { afterEach, describe, expect, it, vi } from "vitest";
import { type GdaGame, type GdaSteamPrices, gdaClient } from "../src/games/gda";
import { compareGame, compareSteamPrice, shadowParity, steamAppId } from "../src/games/gda-parity";

const KEY = "gda_test_abcdefghijklmnop_fixturesecret";
const env = { GDA_ENABLED: "true", GDA_API_URL: "https://gda.example", GDA_API_KEY: KEY };
const meta = { first_release_date: 1600300800, genres: ["Rogue", "Action"], platforms: ["PC"] };
// GDA's own slug differs from TWO web's on purpose: parity joins on the IGDB id.
const game: GdaGame = {
  id: "game-1",
  slug: "game-0b7c",
  external_ids: { igdb: ["113112"] },
  display: { name: "Hades", metadata: meta },
};
const usd = { currency: "USD", exponent: 2, initialMinor: 2499, finalMinor: 1249 };
const prices: GdaSteamPrices = {
  store: "steam",
  productId: "1145360",
  prices: [{ region: "us", status: "priced", price: usd }],
};
const href = "https://store.steampowered.com/app/1145360/?utm=x";
const deals = [{ store: "Steam", href, currency: "USD", amount: 12.49 }];
const local = { igdbId: 113112, name: "Hades", genres: ["Action", "Rogue"], platforms: ["PC"] };
const localGame = { ...local, releaseDate: "2020-09-17", slug: "hades" };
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
  });
});

describe("GDA parity harness", () => {
  it("compares game fields and Steam prices in minor units", () => {
    expect(steamAppId("https://store.steampowered.com/app/1145360/Hades/")).toBe("1145360");
    expect(steamAppId("https://evil.example/app/1145360")).toBeNull();
    expect(compareGame(localGame, game)).toEqual([]);
    expect(compareGame({ ...localGame, name: "Hades II" }, game)).toEqual(["name"]);
    expect(compareSteamPrice({ currency: "USD", amount: 12.49 }, prices, "us")).toEqual([]);
    expect(compareSteamPrice({ currency: "USD", amount: 9.99 }, prices, "us")).toEqual([
      "finalMinor",
    ]);
    expect(compareSteamPrice({ currency: "USD", amount: 1 }, prices, "gb")).toEqual(["status"]);
    const free: GdaSteamPrices = {
      ...prices,
      prices: [{ region: "us", status: "no_price", price: null }],
    };
    expect(compareSteamPrice({ currency: "USD", amount: 0 }, free, "us")).toBeNull();
  });

  it("logs field names once per page without the key", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const fetcher = vi.fn<typeof fetch>(async (url) =>
      String(url).includes("/prices/") ? json(prices) : json({ data: game }),
    );
    const client = gdaClient(env, { fetcher, cache: null });
    if (!client) throw new Error("client expected");
    await expect(shadowParity(client, deals, localGame)).resolves.toMatchObject({
      slug: "hades",
      game: [],
      price: { appId: "1145360", mismatches: [] },
    });
    await expect(shadowParity(client, deals)).resolves.toMatchObject({ game: null, slug: null });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(info).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(info.mock.calls)).not.toContain(KEY);
  });
});
