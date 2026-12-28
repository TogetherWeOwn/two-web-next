import { drizzle } from "drizzle-orm/pg-proxy";
import { parse } from "parse5";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { catalogPayloads } from "./fixtures/catalog";
import { APP_ID, CHECKED, change } from "./fixtures/gda-steam-history";
import { attr, elements, textOf } from "./helpers/kit-edit-controls";
import { env } from "./helpers/member-data";
import { siteApp } from "./helpers/site-app";

const [game, deal] = catalogPayloads;
const steam = { store: "steam", productId: String(APP_ID) };
const offer = {
  ...deal.row,
  name: "Steam",
  storeKey: "steam",
  network: "steam",
  linkMethod: "none",
  productHosts: ["store.steampowered.com"],
  product_url: `https://store.steampowered.com/app/${APP_ID}/`,
  observed_at: "2026-12-02T23:50:00.000Z",
  valid_until: "2026-12-03T00:20:00.000Z",
};
const row = { ...game.row, steam_app_id: APP_ID, offers: [offer] };
const older = change("2026-12-02T23:55:00.000Z", 1249);
const current = change(CHECKED, 999);
current.price.discountPercent = 60;

function quote({ observedAt, status, price }) {
  return {
    ...steam,
    prices: [{ region: "us", status, price, checkedAt: observedAt, changedAt: observedAt }],
  };
}

async function gamePage(changes) {
  vi.stubGlobal("fetch", async (input) => {
    const url = new URL(input);
    if (url.pathname === `/v1/games/external/igdb/${row.igdb_id}`) {
      return Response.json({
        data: { id: "game-1", slug: offer.slug, external_ids: { igdb: [String(row.igdb_id)] } },
      });
    }
    if (url.pathname === "/v1/prices/steam" && url.searchParams.get("ids") === steam.productId) {
      return Response.json({ store: "steam", region: "us", items: [quote(current)] });
    }
    if (url.pathname === `/v1/prices/steam/${APP_ID}`) return Response.json(quote(older));
    if (url.pathname === `/v1/prices/steam/${APP_ID}/history`) {
      return Response.json({ ...steam, region: "us", changes, next: null });
    }
    return new Response(null, { status: 404 });
  });
  const response = await siteApp.request(
    game.path,
    {},
    {
      ...env,
      IGDB_GAMES_ENABLED: "true",
      DEALS_HUB_ENABLED: "true",
      GAME_PRICES_ENABLED: "true",
      GDA_ENABLED: "true",
      GDA_API_URL: "https://gda.example.test",
      GDA_API_KEY: "fixture",
      ADMIN_DB: drizzle(async (sql) => ({ rows: sql.includes("FROM games game") ? [row] : [] })),
    },
  );
  expect(response.status).toBe(200);
  const nodes = elements(parse(await response.text()));
  const table = nodes.find(
    (node) => node.tagName === "table" && attr(node, "aria-labelledby") === "game-prices",
  );
  expect(textOf(table)).toContain("View on Steam");
  const script = nodes.find((node) => attr(node, "data-testid") === "catalog-jsonld");
  const product = JSON.parse(textOf(script))["@graph"].find((node) => node.offers);
  return {
    visible: elements(table)
      .filter((node) => node.tagName === "strong")
      .map((node) => textOf(node).replaceAll("\u00a0", " ")),
    structured: product.offers.offers.map((item) => item.price),
  };
}

// Only the history response differs.
let currentHistory;
let olderHistory;
beforeAll(async () => {
  vi.useFakeTimers({ now: Date.parse(CHECKED), toFake: ["Date", "performance"] });
  currentHistory = await gamePage([current, older]);
  olderHistory = await gamePage([older]);
});

afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("shows the current Steam offer when history has advanced past the separate quote", () => {
  expect(currentHistory).toEqual({ visible: ["USD 9.99"], structured: [9.99] });
});

it("bug f6728e9c: the game page shows the newer Steam price even when history matches an older quote", () => {
  expect(olderHistory).toEqual({ visible: ["USD 9.99"], structured: [9.99] });
});
