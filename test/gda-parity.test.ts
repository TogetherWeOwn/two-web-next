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

afterEach(() => vi.restoreAllMocks());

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
    expect(compareSteamPrice({ currency: "USD", amount: 0 }, free, "us")).toEqual([
      "free_no_price",
    ]);
  });

  it("logs field names once per page without the key", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const fetcher = vi.fn<typeof fetch>(async (url) =>
      String(url).includes("/prices/") ? Response.json(prices) : Response.json({ data: game }),
    );
    const client = gdaClient(env, { fetcher });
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

  it("keeps the Steam result when GDA sends an unrepresentable release date", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const badDate = { ...game, display: { name: "Hades", metadata: { first_release_date: 1e15 } } };
    const client = gdaClient(env, {
      fetcher: async (url) =>
        String(url).includes("/prices/") ? Response.json(prices) : Response.json({ data: badDate }),
    });
    if (!client) throw new Error("client expected");
    await expect(shadowParity(client, deals, localGame)).resolves.toMatchObject({
      game: "invalid",
      price: { appId: "1145360", mismatches: [] },
    });
  });
});
