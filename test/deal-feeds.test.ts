import { describe, expect, it, vi } from "vitest";
import { fetchStorePrices } from "../src/games/deal-feeds";

const now = new Date("2026-10-01T12:00:00Z");
const humble = "https://www.humblebundle.com/store/sample";
const twoGame = "https://2game.com/en-us/sample";
const indieGala = "https://www.indiegala.com/store/game/example-game/123";
const config = {
  DEALS_PRODUCT_MAP: JSON.stringify({
    steam: { "123": 45 },
    "humble-bundle": { product_10_sample: { igdbId: 45, productUrl: humble } },
    "2game": { sample: { igdbId: 45, productUrl: twoGame } },
    indiegala: { "123": { igdbId: 45, productUrl: indieGala } },
  }),
  IMPACT_ACCOUNT_SID: "test",
  IMPACT_AUTH_TOKEN: "fixture",
  IMPACT_HUMBLE_CATALOG_ID: "10",
  IMPACT_HUMBLE_CAMPAIGN_ID: "20",
  TWO_GAME_FEED_URL: "https://2game.com/feed",
  GDA_API_URL: "https://gda.example.test",
  GDA_API_KEY: "fixture",
};

describe("direct store feeds", () => {
  it("checks the mapped app and reads the US Steam price", async () => {
    const price = { currency: "USD", initial: 1000, final: 499 };
    const data = { steam_appid: 123, type: "game", price_overview: price };
    const fetcher = vi.fn<typeof fetch>();
    fetcher.mockResolvedValue(Response.json({ "123": { success: true, data } }));
    expect(await fetchStorePrices("steam", config, now, fetcher)).toMatchObject([
      { igdbId: 45, priceMinor: 499, discounted: true },
    ]);
    expect(String(fetcher.mock.calls[0]?.[0])).toContain("appids=123&cc=us");
  });

  it("reads Humble's Impact catalog and checks the campaign and the tracked SKU", async () => {
    const tracked = "https://humblebundle.sjv.io/c/10/20/20?prodsku=sample";
    const item = {
      Id: "product_10_sample",
      CatalogId: "10",
      CampaignId: "20",
      CatalogItemId: "sample",
      Url: `${tracked}&u=${encodeURIComponent(humble)}&intsrc=CATF_01`,
      StockAvailability: "InStock",
      Currency: "USD",
      CurrentPrice: "9.99",
      OriginalPrice: "25.00",
      ExpirationDate: "2026-10-01T12:05:00Z",
    };
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(item))
      .mockResolvedValueOnce(Response.json({ ...item, Url: "https://itad.link/bad" }))
      .mockResolvedValueOnce(Response.json({ ...item, Url: `${tracked}&u=https://itad.link/bad` }))
      .mockResolvedValueOnce(Response.redirect("https://untrusted.example.test", 302));
    expect(await fetchStorePrices("humble-bundle", config, now, fetcher)).toMatchObject([
      { priceMinor: 999, affiliateUrl: item.Url, validUntil: new Date(item.ExpirationDate) },
    ]);
    expect(String(fetcher.mock.calls[0]?.[0])).toContain("https://api.impact.com/");
    expect(fetcher.mock.calls[0]?.[1]?.redirect).toBe("manual");
    expect(await fetchStorePrices("humble-bundle", config, now, fetcher)).toEqual([]);
    expect(await fetchStorePrices("humble-bundle", config, now, fetcher)).toEqual([]);
    await expect(fetchStorePrices("humble-bundle", config, now, fetcher)).rejects.toThrow("(302)");
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it("requires the verified 2Game product and a merchant-owned feed", async () => {
    const item = {
      id: "sample",
      currency: "USD",
      productUrl: twoGame,
      inStock: true,
      priceCents: 300,
    };
    const bad = { ...item, productUrl: "https://2game.com.evil.test/en-us/sample" };
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json([bad, item]));
    expect(await fetchStorePrices("2game", config, now, fetcher)).toMatchObject([
      { priceMinor: 300 },
    ]);
    await expect(
      fetchStorePrices("2game", { ...config, TWO_GAME_FEED_URL: humble }, now, fetcher),
    ).rejects.toThrow("2Game feed configuration");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("imports only mapped, discounted US IndieGala offers from Game Data API", async () => {
    const item = {
      store: "indiegala",
      region: "us",
      productId: "123",
      status: "priced",
      storeUrl: `${indieGala}?ref=untrusted`,
      price: { currency: "USD", exponent: 2, initialMinor: 1200, finalMinor: 600 },
    };
    const invalid = [
      { ...item, productId: "456" },
      { ...item, store: "another-store" },
      { ...item, region: "gb" },
      { ...item, status: "stale" },
      { ...item, storeUrl: "https://different.example.test/product/123" },
      { ...item, price: { ...item.price, finalMinor: 1200 } },
      { ...item, price: { ...item.price, finalMinor: 10, currency: "EUR" } },
      { ...item, price: { ...item.price, finalMinor: 10, exponent: 3 } },
    ];
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ items: [item] }));
    expect(await fetchStorePrices("indiegala", config, now, fetcher)).toEqual([
      {
        offerKey: "123",
        igdbId: 45,
        priceMinor: 600,
        discounted: true,
        productUrl: indieGala,
        validUntil: new Date("2026-10-01T12:30:00Z"),
      },
    ]);
    expect(String(fetcher.mock.calls[0]?.[0])).toBe(
      "https://gda.example.test/v1/deals?store=indiegala&region=us&currency=USD&limit=100",
    );
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({
      headers: { authorization: "Bearer fixture" },
      redirect: "manual",
    });
    for (const row of invalid) {
      fetcher.mockResolvedValueOnce(Response.json({ items: [row] }));
      expect(await fetchStorePrices("indiegala", config, now, fetcher)).toEqual([]);
    }
  });
});
