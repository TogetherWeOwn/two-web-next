import { expect, it } from "vitest";
import { gameJsonLd } from "../src/games/catalog-seo";
import { type GdaPrice, gamePriceBlock, priceBlockOffers } from "../src/games/price-block";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";

// One region of GET /v1/prices/{store}/{productId}, in the Game Data API's published shape.
const price = (store: string, json: string, extra: Partial<GdaPrice> = {}): GdaPrice => ({
  ...JSON.parse(`{"region":"us","status":"priced","price":${json},
    "changedAt":"2026-12-02T09:00:00Z","checkedAt":"2026-12-03T10:00:00Z",
    "lows":{"currency":"USD","trackedSince":"2025-01-01T00:00:00Z",
      "allTime":{"finalMinor":999,"since":"2025-06-01T00:00:00Z","sinceExact":true},
      "months12":{"finalMinor":1499,"since":"2026-03-01T00:00:00Z","sinceExact":true},
      "months3":{"finalMinor":1999,"since":"2026-11-01T00:00:00Z","sinceExact":false}},
    "provenance":{"store":"${store}","storeUrl":"https://${store}.example/app/1"}}`),
  ...extra,
});
const usd = (final: number, initial = final) =>
  `{"currency":"USD","exponent":2,"initialMinor":${initial},"finalMinor":${final},"discountPercent":${100 - Math.round((final / initial) * 100)}}`;
// GET .../history `changes`, deliberately out of order.
const history = JSON.parse(`[
  {"observedAt":"2026-11-01T00:00:00Z","status":"priced","price":{"currency":"USD","exponent":2,"finalMinor":1999}},
  {"observedAt":"2025-01-01T00:00:00Z","status":"priced","price":{"currency":"USD","exponent":2,"finalMinor":3999}},
  {"observedAt":"2026-06-01T00:00:00Z","status":"priced","price":{"currency":"USD","exponent":2,"finalMinor":3999}}]`);
const old = { changedAt: "2025-01-01T00:00:00Z", lows: null };
const sale = { history, saleEndsAt: "2026-12-06T12:00:00Z", subscriptions: ["GAME_PASS", "X"] };
const inputs = [
  { storeName: "GOG", price: price("gog", usd(2999), old) },
  { storeName: "Steam", price: price("steam", usd(1999, 3999)), ...sale },
  { storeName: "Epic", price: price("epic", "null", { status: "stale" }) },
  { storeName: "Ubisoft", price: price("ubisoft", "null", { status: "unavailable" }) },
];
const now = Date.parse("2026-12-03T12:00:00Z");
// Intl separates the currency code with a no-break space.
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll("\u00a0", " "));

it("builds offers, lows, change and sale signals from GDA price responses", () => {
  const block = plain(gamePriceBlock(inputs, now));
  const rows = block?.offers.map((o) => [o.store, o.price, o.regular, o.statusText, o.endsIn]);
  expect(rows).toEqual([
    ["GOG", "USD 29.99", null, null, null],
    ["Steam", "USD 19.99", "USD 39.99", null, "in 3 days"],
    ["Epic", null, null, "Price not confirmed recently", null],
  ]);
  expect(block?.offers.map((o) => o.changedRecently)).toEqual([false, true, false]);
  expect(block?.lows.allTime).toMatchObject({
    price: "USD 9.99",
    store: "Steam",
    since: "2025-06-01",
  });
  expect(block?.lows.months3).toMatchObject({ price: "USD 19.99", sinceExact: false });
  expect(block?.subscriptions).toEqual(["Xbox Game Pass"]);
  expect(block?.chart).toMatchObject({ store: "Steam", from: "2025-01-01", changes: 3 });
  expect(block?.chart?.path).toMatch(/^M0 4\.0H\d+\.\dV4\.0H\d+\.\dV76\.0H300$/);
  expect(gamePriceBlock(inputs.slice(2), now)).toBeNull();
});

it("adds priced offers to the VideoGame JSON-LD", () => {
  const game = JSON.parse('{"name":"Game","genres":[],"platforms":[]}');
  const offers = priceBlockOffers(gamePriceBlock(inputs, now));
  const ld = gameJsonLd("https://two.test/games/game", game, [], false, offers);
  const aggregate = JSON.parse(ld)["@graph"][1].offers;
  expect([aggregate["@type"], aggregate.lowPrice, aggregate.highPrice]).toEqual([
    "AggregateOffer",
    19.99,
    29.99,
  ]);
  expect(aggregate.offers[1]).toMatchObject({
    url: "https://steam.example/app/1",
    validThrough: sale.saleEndsAt,
  });
  expect(aggregate.offers[0]).not.toHaveProperty("validThrough");
});

it("renders the price block with an accessible SVG history", async () => {
  const { renderPage, cleanup } = await createKitSsrRenderer("web/src/lib/GamePriceBlock.svelte");
  try {
    const html = plain(renderPage({}, { block: gamePriceBlock(inputs, now) }));
    for (const text of [
      "Price change detected",
      ">in 3 days</time>",
      "Xbox Game Pass",
      "9.99 at Steam",
    ])
      expect(html).toContain(text);
    expect(html).toContain('role="img" aria-labelledby="price-chart-caption"');
    expect(html).not.toContain("Ubisoft");
  } finally {
    cleanup();
  }
});
