import { afterEach, describe, expect, it, vi } from "vitest";
import { type GdaGame, type GdaSteamPrices, gdaClient } from "../src/games/gda";
import { compareGame, compareSteamPrice, shadowParity, steamAppId } from "../src/games/gda-parity";

const KEY = "gda_test_fixturefixturefi_secret";
const env = { GDA_ENABLED: "true", GDA_API_URL: "https://gda.example", GDA_API_KEY: KEY };
const meta = { first_release_date: 1600300800, genres: ["Rogue", "Action"], platforms: ["PC"] };
const game: GdaGame = {
  id: "game-1",
  slug: "hades",
  external_ids: { steam: ["1145360"] },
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
const local = {
  name: "Hades",
  genres: ["Action", "Rogue"],
  platforms: ["PC"],
  deals,
  releaseDate: "2020-09-17",
};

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

  it("sends the bearer key, unwraps the contract and serves repeats from the edge cache", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: game }));
    const cache = memoryCache();
    const client = gdaClient(env, { fetcher, cache });
    expect(await client?.gameBySlug("hades")).toEqual({ ok: true, data: game, cached: false });
    expect(await client?.gameBySlug("hades")).toEqual({ ok: true, data: game, cached: true });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect(url).toBe("https://gda.example/v1/games/slug/hades?view=display");
    expect(init).toMatchObject({ redirect: "manual", headers: { authorization: `Bearer ${KEY}` } });
    expect([...cache.entries.keys()].join()).not.toContain(KEY);
  });

  it("maps failures to fixed labels without throwing or leaking the key", async () => {
    const timeout = Object.assign(new Error(`timed out ${KEY}`), { name: "TimeoutError" });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 307, headers: { location: "/x" } }))
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockRejectedValueOnce(timeout)
      .mockRejectedValueOnce(new TypeError(KEY))
      .mockResolvedValueOnce(Response.json({ data: { slug: "hades" } }));
    const client = gdaClient(env, { fetcher, cache: null });
    const results = [];
    for (let i = 0; i < 6; i++) results.push(await client?.gameBySlug("hades"));
    const reasons = results.map((result) => (result?.ok ? "ok" : result?.reason)).join();
    expect(reasons).toBe("moved,limited,unauthorized,timeout,network,invalid");
    expect(JSON.stringify(results)).not.toContain(KEY);
    expect(await client?.steamPrices("0x1", "us")).toEqual({ ok: false, reason: "invalid" });
    expect(fetcher).toHaveBeenCalledTimes(6);
  });
});

describe("GDA parity harness", () => {
  it("compares game fields and Steam prices in minor units", () => {
    expect(steamAppId("https://store.steampowered.com/app/1145360/Hades/")).toBe("1145360");
    expect(steamAppId("https://evil.example/app/1145360")).toBeNull();
    expect(compareGame(local, game)).toEqual([]);
    expect(compareGame({ ...local, name: "Hades II" }, game)).toEqual([
      { field: "name", local: "Hades II", remote: "Hades" },
    ]);
    expect(compareSteamPrice({ currency: "USD", amount: 12.49 }, prices, "us")).toEqual([]);
    expect(compareSteamPrice({ currency: "USD", amount: 9.99 }, prices, "us")).toEqual([
      { field: "finalMinor", local: 999, remote: 1249 },
    ]);
    expect(compareSteamPrice({ currency: "USD", amount: 1 }, prices, "gb")).toEqual([
      { field: "status", local: "priced", remote: null },
    ]);
  });

  it("logs one report per page without the key", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const fetcher = vi.fn<typeof fetch>(async (url) =>
      String(url).includes("/prices/") ? Response.json(prices) : Response.json({ data: game }),
    );
    const client = gdaClient(env, { fetcher, cache: null });
    if (!client) throw new Error("client expected");
    await expect(shadowParity(client, deals, { ...local, slug: "hades" })).resolves.toMatchObject({
      game: [],
      price: { appId: "1145360", mismatches: [] },
    });
    await expect(shadowParity(client, deals)).resolves.toMatchObject({ game: null, slug: null });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(info).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(info.mock.calls)).not.toContain(KEY);
  });
});
