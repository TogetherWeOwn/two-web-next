import { afterEach, expect, it, vi } from "vitest";
import { GDA_READ_TIMEOUT_MS, gdaGamePage, gdaReadClient } from "../src/games/gda-read";
import { APP_ID, CHECKED, change, history, latest } from "./fixtures/gda-steam-history";

const deal = {
  store: "Steam",
  href: latest.provenance.storeUrl,
  currency: "USD",
  amount: 19.99,
  price: "USD 19.99",
  observedAt: "2026-12-02T23:50:00.000Z",
  validUntil: "2026-12-03T00:20:00.000Z",
  historicalLow: null,
  isHistoricalLow: false,
};
const page = { name: "Hades", genres: [], platforms: [], releaseDate: null, deals: [deal] };
const { store, productId, region } = history;
const older = { ...latest, checkedAt: "2026-12-02T23:55:00.000Z" };
const current = {
  ...latest,
  changedAt: CHECKED,
  price: { ...latest.price, finalMinor: 999, discountPercent: 60 },
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([
  ["an older batch", older, current],
  ["a stale batch", { ...latest, status: "stale", price: null }, current],
  ["a timed-out batch", null, current],
  ["an older individual quote", current, older],
] as const)("shows the current Steam price and chart with %s", async (_, batch, single) => {
  vi.useFakeTimers({
    now: Date.parse(CHECKED),
    toFake: ["Date", "performance", "setTimeout", "clearTimeout"],
  });
  vi.stubGlobal("fetch", async (input: string) => {
    const { pathname } = new URL(input);
    if (pathname === "/v1/prices/steam") {
      if (!batch) return new Promise(() => {});
      const items = [{ store, productId, prices: [{ region, ...batch }] }];
      return Response.json({ store, region, items });
    }
    if (pathname === `/v1/prices/steam/${APP_ID}`)
      return Response.json({ store, productId, prices: [{ region, ...single }] });
    if (pathname === `/v1/prices/steam/${APP_ID}/history`)
      return Response.json({
        ...history,
        changes: [change(CHECKED, 999), ...history.changes.slice(0, 1)],
      });
    return new Response(null, { status: 404 });
  });
  const client = gdaReadClient({
    GDA_ENABLED: "true",
    GDA_API_URL: "https://gda.example.test",
    GDA_API_KEY: "fixture",
  });
  if (!client) throw new Error("Expected GDA enabled");
  const result = gdaGamePage(client, page, 113112, "hades", APP_ID);
  await vi.advanceTimersByTimeAsync(GDA_READ_TIMEOUT_MS);
  const { prices } = await result;
  expect(prices?.offers.map((offer) => offer.amount)).toEqual([9.99]);
  expect(prices?.chart?.steps).toContain("USD\u00a09.99 from 2026-12-03");
});
