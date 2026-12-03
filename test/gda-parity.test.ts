import { describe, expect, it } from "vitest";
import type { GdaGame, GdaSteamPrices } from "../src/games/gda";
import { compareGame, compareSteamPrice, steamAppId } from "../src/games/gda-parity";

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
const local = { name: "Hades", genres: ["Action", "Rogue"], platforms: ["PC"] };
const localGame = { ...local, releaseDate: "2020-09-17" };

describe("GDA parity labels", () => {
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
});
