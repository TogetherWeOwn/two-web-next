import { drizzle } from "drizzle-orm/pg-proxy";
import { parse } from "parse5";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { catalogPayloads } from "./fixtures/catalog";
import { attr, elements, textOf } from "./helpers/kit-edit-controls";
import { env } from "./helpers/member-data";
import { siteApp } from "./helpers/site-app";

const [game, deal] = catalogPayloads;
const checkedAt = "2026-11-29T12:05:00.000Z";

// Two Steam products mapped to the same IGDB game. Only app 101 has a history chart.
function steamDeal(appId, priceMinor) {
  return {
    ...deal.row,
    id: `00000000-0000-4000-8000-000000000${appId}`,
    name: "Steam",
    storeKey: "steam",
    network: "steam",
    linkMethod: "none",
    affiliateTag: null,
    paramName: null,
    utmTemplate: null,
    productHosts: ["store.steampowered.com"],
    product_url: `https://store.steampowered.com/app/${appId}`,
    price_minor: priceMinor,
    historical_low_cents: 800,
    is_historical_low: priceMinor === 800,
  };
}

const catalog = {
  ...game.row,
  steam_app_id: 101,
  offers: [steamDeal(101, 1200), steamDeal(202, 800)],
};
const db = drizzle(async (sql) => ({ rows: sql.includes("FROM games game") ? [catalog] : [] }));

function quote(productId, finalMinor) {
  const price = { currency: "USD", exponent: 2, initialMinor: 1200, finalMinor };
  const entry = { region: "us", status: "priced", price, checkedAt, changedAt: checkedAt };
  return { store: "steam", productId, prices: [entry] };
}

async function visit(withHistory) {
  const primary = quote("101", 1000);
  const items = [primary, quote("202", 600)];
  vi.stubGlobal("fetch", async (input) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input);
    if (pathname === "/v1/prices/steam")
      return Response.json({ store: "steam", region: "us", items });
    if (pathname === "/v1/prices/steam/101") return Response.json(primary);
    if (pathname === "/v1/prices/steam/101/history" && withHistory) {
      const { status, price } = primary.prices[0];
      return Response.json({
        store: "steam",
        productId: "101",
        region: "us",
        next: null,
        changes: [{ observedAt: checkedAt, status, price, provenance: { store: "steam" } }],
      });
    }
    return new Response(null, { status: 404 });
  });

  const response = await siteApp.request(
    game.path,
    {},
    {
      ...env,
      ADMIN_DB: db,
      IGDB_GAMES_ENABLED: "true",
      DEALS_HUB_ENABLED: "true",
      GAME_PRICES_ENABLED: "true",
      GDA_ENABLED: "true",
      GDA_API_URL: "https://gda.example.test",
      GDA_API_KEY: "synthetic",
    },
  );
  expect(response.status).toBe(200);
  const page = elements(parse(await response.text()));
  expect(page.some((el) => attr(el, "id") === "price-chart-caption")).toBe(withHistory);
  const table = page.find(
    (el) => el.tagName === "table" && attr(el, "aria-labelledby") === "game-prices",
  );
  const body = elements(table).find((el) => el.tagName === "tbody");
  const rows = elements(body).filter((el) => el.tagName === "tr");
  const script = page.find((el) => attr(el, "data-testid") === "catalog-jsonld");
  const product = JSON.parse(textOf(script))["@graph"].find((node) => node.offers);
  const app = (url) => new URL(url).pathname.split("/")[2];
  return {
    table: rows
      .map((row) => {
        const cells = elements(row);
        const link = cells.find((el) => el.tagName === "a");
        const price = cells.find((el) => el.tagName === "strong");
        return `${app(attr(link, "href"))} ${textOf(price).replace(/\s+/g, " ")}`;
      })
      .sort(),
    jsonLd: product.offers.offers
      .map(({ url, priceCurrency, price }) => `${app(url)} ${priceCurrency} ${price.toFixed(2)}`)
      .sort(),
  };
}

const both = ["101 USD 10.00", "202 USD 6.00"];
let withoutHistory;
let withHistory;

// Keep request and parsing failures outside the expected failure.
beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-29T12:10:00Z") });
  withoutHistory = await visit(false);
  withHistory = await visit(true);
  expect(withHistory.table).toContain("101 USD 10.00");
  expect(withHistory.jsonLd).toContain("101 USD 10.00");
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("lists both Steam offers when price history is unavailable", () => {
  expect(withoutHistory).toEqual({ table: both, jsonLd: both });
});

it("bug 4796da20: showing one Steam app's price history keeps the other app's offer", () => {
  expect(withHistory).toEqual({ table: both, jsonLd: both });
});
