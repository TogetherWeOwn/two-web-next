import { expect, it } from "vitest";
import { gameJsonLd } from "../src/games/catalog-seo";
import {
  type GdaChange,
  type GdaPrice,
  gamePriceBlock,
  priceBlockOffers,
} from "../src/games/price-block";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";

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
const history = JSON.parse(`[
  {"observedAt":"2026-03-01T00:00:00Z","status":"unavailable","price":null},
  {"observedAt":"2026-12-02T09:00:00Z","status":"priced","price":{"currency":"USD","exponent":2,"finalMinor":1999}},
  {"observedAt":"2025-01-01T00:00:00Z","status":"priced","price":{"currency":"USD","exponent":2,"finalMinor":3999}},
  {"observedAt":"2026-06-01T00:00:00Z","status":"priced","price":{"currency":"USD","exponent":2,"finalMinor":3999}}]`);
const sale = { history, saleEndsAt: "2026-12-06T12:00:00Z", subscriptions: ["GAME_PASS", "X"] };
const gog = { storeName: "GOG", price: price("gog", usd(2999), { lows: null }) };
const steam = { storeName: "Steam", price: price("steam", usd(1999, 3999)), ...sale };
const stale = { storeName: "Epic", price: price("epic", "null", { status: "stale" }) };
const gone = { storeName: "Ubisoft", price: price("ubisoft", "null", { status: "unavailable" }) };
const inputs = [gog, steam, stale, gone];
const now = Date.parse("2026-12-03T12:00:00Z");
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll("\u00a0", " "));

it("builds offers, lows, change and sale signals from GDA price responses", () => {
  const block = plain(gamePriceBlock(inputs, now));
  const rows = block?.offers.map((o) => `${o.price ?? o.statusText} ${o.regular} ${o.endsIn}`);
  expect(rows?.join(" | ")).toBe(
    `USD 29.99 null null | USD 19.99 USD 39.99 in 3 days | Price not confirmed recently null null`,
  );
  expect(block?.offers.map((o) => o.changedRecently)).toEqual([false, true, false]);
  const allTime = block?.lows.allTime;
  expect(`${allTime?.price} ${allTime?.store} ${allTime?.since}`).toBe("USD 9.99 Steam 2025-06-01");
  expect(block?.lows.months3).toMatchObject({ price: "USD 19.99", sinceExact: false });
  expect(block?.subscriptions).toEqual(["Xbox Game Pass"]);
  expect(block?.chart?.steps).toBe(
    "USD 39.99 from 2025-01-01; no price from 2026-03-01; USD 39.99 from 2026-06-01; USD 19.99 from 2026-12-02",
  );
  expect(block?.chart?.path).toMatch(/^M0\.0 4\.0H[\d.]+M[\d.]+ 4\.0H[\d.]+V76\.0H300$/);
  expect(gamePriceBlock([stale, gone], now)).toBeNull();
});

it.each(["2026-11-30T13:00:00Z", "2026-11-30T08:00:00-05:00"])(
  "flags a price drop 71 hours ago as recent when recorded at %s",
  (observedAt) => {
    const amount = (finalMinor: number) => ({ currency: "USD", exponent: 2, finalMinor });
    const drop: GdaChange[] = [
      { observedAt, status: "priced", price: amount(1999) },
      { observedAt: "2026-11-30T11:00:00Z", status: "priced", price: amount(3999) },
    ];
    expect(gamePriceBlock([{ ...steam, history: drop }], now)?.offers[0]?.changedRecently).toBe(
      true,
    );
  },
);

it("keeps each store's currency and hides a discount whose sale has ended", () => {
  const jpy =
    '{"currency":"JPY","exponent":0,"initialMinor":1400,"finalMinor":1400,"discountPercent":0}';
  const ended = { ...steam, saleEndsAt: "2026-12-01T00:00:00Z" };
  const block = plain(gamePriceBlock([{ ...gog, price: price("steam", jpy) }, gog, ended], now));
  const shown = block?.offers.map((o) => o.price ?? o.statusText).join(" | ");
  expect(shown).toBe("JPY 1,400 | USD 29.99 | Sale ended; price not confirmed yet");
  const tbd = priceBlockOffers(gamePriceBlock([{ ...steam, saleEndsAt: "TBD" }], now));
  expect(tbd[0]?.validUntil).toBeNull();
});

it("adds priced offers to the VideoGame JSON-LD", () => {
  const game = JSON.parse('{"name":"Game","genres":[],"platforms":[]}');
  const offers = priceBlockOffers(gamePriceBlock(inputs, now));
  const deal = { store: "steam", amount: 9, currency: "USD", href: "https://deal.test" };
  const ld = gameJsonLd("https://two.test/games/game", game, [deal] as never, null, offers);
  const node = JSON.parse(ld)["@graph"][1];
  const aggregate = node.offers;
  expect(node["@type"]).toEqual(["VideoGame", "Product"]);
  expect(`${aggregate["@type"]} ${aggregate.lowPrice}-${aggregate.highPrice}`).toBe(
    "AggregateOffer 19.99-29.99",
  );
  expect(aggregate.offers[1].url + aggregate.offers[1].validThrough).toBe(
    "https://steam.example/app/12026-12-06T12:00:00.000Z",
  );
  expect(aggregate.offers[0]).not.toHaveProperty("validThrough");
});

it("renders the price block with an accessible SVG history", async () => {
  const { renderPage, cleanup } = await createKitSsrRenderer("web/src/lib/GamePriceBlock.svelte");
  try {
    const html = plain(renderPage({}, { block: gamePriceBlock(inputs, now) }));
    for (const text of ["Price change detected", ">in 3 days</time>", "Game Pass", "9.99 at Steam"])
      expect(html).toContain(text);
    expect(html).toContain('role="img" aria-labelledby="price-chart-caption"');
    expect(html).toContain('d="M0.0 4.0');
    expect(html).toContain(
      "Recent US price history at Steam. USD 39.99 from 2025-01-01; no price from 2026-03-01; USD 39.99 from 2026-06-01; USD 19.99 from 2026-12-02.",
    );
    expect(html).not.toContain("Ubisoft");
  } finally {
    cleanup();
  }
});
