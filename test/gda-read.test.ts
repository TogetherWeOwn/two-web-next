import { afterEach, describe, expect, it, vi } from "vitest";
import { type GdaGame, type GdaPrice, gdaClient } from "../src/games/gda";
import {
  GDA_READ_DEAL_LIMIT,
  GDA_READ_TIMEOUT_MS,
  gdaDeals,
  gdaGamePage,
} from "../src/games/gda-read";
import { priceBlockOffers } from "../src/games/price-block";

const KEY = "gda_test_abcdefghijklmnop_fixturesecret";
const env = { GDA_ENABLED: "true", GDA_API_URL: "https://gda.example", GDA_API_KEY: KEY };
const meta = { first_release_date: 1600300800, genres: ["Roguelike"], platforms: [] };
const remote: GdaGame = {
  id: "game-1",
  slug: "game-0b7c",
  external_ids: { igdb: ["113112"] },
  display: { name: "Hades", metadata: meta },
};
const NOW = "2026-12-03T00:00:00.000Z";
type Amount = { currency?: string; exponent?: number; initialMinor?: number; finalMinor?: number };
const priced = (amount: Amount = {}, checkedAt = NOW): Omit<GdaPrice, "region"> => ({
  status: "priced",
  checkedAt,
  price: { currency: "USD", exponent: 2, initialMinor: 2499, finalMinor: 1249, ...amount },
});
const claims = { historicalLow: "low", isHistoricalLow: true, validUntil: "2026-12-31T00:00Z" };
const href = (appId: string) => `https://store.steampowered.com/app/${appId}/`;
const base = { store: "Steam", currency: "USD", price: "", observedAt: "2026-12-02T00:00Z" };
const steam = (id: string, amount = 19.99) => ({ ...base, ...claims, id, href: href(id), amount });
const humble = { ...steam("1"), store: "Humble Bundle", href: "https://www.humblebundle.com/x" };
const local = { name: "Hades", genres: ["Action"], platforms: ["PC"], releaseDate: null };
const page = { ...local, community: { members: 3 }, deals: [steam("1145360"), humble] };

let info: ReturnType<typeof vi.spyOn>;
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
function client(reply: (appId: string) => unknown = () => priced(), game = remote, ms?: number) {
  info = vi.spyOn(console, "info").mockImplementation(() => {});
  const fetcher = vi.fn<typeof fetch>(async (url) => {
    const appId = /\/prices\/steam\/(\d+)$/.exec(new URL(String(url)).pathname)?.[1];
    if (!appId) return Response.json({ data: game });
    const entry = reply(appId);
    if (entry === "hang") return new Promise<Response>(() => {});
    if (entry === "down") return new Response("", { status: 503 });
    const prices = [{ region: "us", ...(entry as object) }];
    return Response.json({ store: "steam", productId: appId, prices });
  });
  const gda = gdaClient(env, { fetcher, timeoutMs: ms });
  if (!gda) throw new Error("client expected");
  return { gda, fetcher };
}
const lastLog = () => info.mock.calls.at(-1)?.[0];

describe("GDA read path", () => {
  it("serves GDA fields and a fresher Steam quote, keeping what GDA lacks", async () => {
    const { gda, fetcher } = client();
    const { game: served, prices } = await gdaGamePage(gda, page, 113112, "hades");
    expect(prices).toBeNull();
    expect(served).toMatchObject({
      genres: ["Roguelike"],
      platforms: ["PC"],
      community: page.community,
    });
    expect(served.releaseDate).toBe("2020-09-17");
    expect(served.deals[0]).toMatchObject({
      amount: 12.49,
      price: "USD 12.49",
      historicalLow: null,
      isHistoricalLow: false,
      observedAt: NOW,
      validUntil: "2026-12-06T00:00:00.000Z",
    });
    expect(served.deals[1]).toBe(humble);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(lastLog()).toEqual({
      event: "gda_read",
      slug: "hades",
      game: ["genres", "platforms", "releaseDate"],
      deals: { finalMinor: 1 },
    });
    expect(JSON.stringify(info.mock.calls)).not.toContain(KEY);
  });

  it("keeps the catalog date when GDA's cannot be formatted", async () => {
    const far = {
      ...remote,
      display: { name: "Hades", metadata: { first_release_date: -8.64e12 } },
    };
    const { game: served } = await gdaGamePage(client(undefined, far).gda, page, 113112, "hades");
    expect(served).toMatchObject({ releaseDate: null, deals: [{ amount: 12.49 }, humble] });
  });

  it("keeps the displayed catalog offer when GDA returns inverted Steam amounts", async () => {
    const offer = { ...steam("1145360"), price: "USD 19.99" };
    const { gda } = client(() => priced({ finalMinor: 2500 }));
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(NOW));

    expect(await gdaDeals(gda, [offer])).toEqual([offer]);
    expect(lastLog()).toMatchObject({ deals: { invalid: 1 } });
    const served = await gdaGamePage(gda, { ...page, deals: [offer] }, 113112, "hades");
    expect(served.game.deals).toEqual([offer]);
    expect(lastLog()).toMatchObject({ deals: { invalid: 1 } });
  });

  it("falls back per offer and drops sales GDA has seen end from /deals", async () => {
    const replies: Record<string, unknown> = {
      2: "down",
      3: { status: "no_price", price: null },
      4: priced({ currency: "EUR" }),
      5: priced({ exponent: 3 }),
      6: priced({}, "2026-12-03T00:00:00.001Z"),
      7: priced({ initialMinor: 1999, finalMinor: 1999 }),
    };
    const deals = ["2", "3", "4", "5", "6", "7"].map((id) => steam(id, id === "3" ? 0 : 19.99));
    const { gda } = client((id) => replies[id]);
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(NOW));
    const served = await gdaDeals(gda, deals.slice(0, 5));
    expect(served).toEqual(deals.slice(0, 5));
    expect(lastLog()).toMatchObject({
      deals: { upstream: 1, free_no_price: 1, currency: 1, exponent: 1, checkedAt: 1 },
    });
    expect(await gdaDeals(gda, deals.slice(5))).toEqual([]);
    const { game } = await gdaGamePage(
      client((id) => replies[id]).gda,
      { ...page, deals: deals.slice(5) },
      1,
      "x",
    );
    expect(game.deals[0]).toMatchObject({ amount: 19.99, isHistoricalLow: true });
    const hung = client(() => "hang", remote, 5).gda;
    expect(await gdaDeals(hung, deals.slice(0, 1))).toEqual(deals.slice(0, 1));
  });

  it("keeps a valid zero-price Steam offer on /deals", async () => {
    const { gda } = client(() => priced({ initialMinor: 0, finalMinor: 0 }));
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(NOW));
    expect(await gdaDeals(gda, [steam("1145360")])).toMatchObject([
      { amount: 0, price: "USD 0.00", observedAt: NOW },
    ]);
  });

  it("spends the lookup budget only on offers it can price", async () => {
    const { gda, fetcher } = client();
    const aud = Array.from({ length: 8 }, (_, i) => ({ ...steam(String(i + 1)), currency: "AUD" }));
    const usd = Array.from({ length: GDA_READ_DEAL_LIMIT + 2 }, (_, i) => steam(String(i + 20)));
    const served = await gdaDeals(gda, [...aud, ...usd]);
    expect(fetcher).toHaveBeenCalledTimes(GDA_READ_DEAL_LIMIT);
    expect(served.filter((deal) => deal.amount === 12.49)).toHaveLength(GDA_READ_DEAL_LIMIT);
    expect(served.at(-1)).toBe(usd.at(-1));
  });
});

const APP_ID = 1145360;
const CHANGED = "2026-12-02T18:00:00.000Z";
const provenance = {
  store: "steam",
  storeUrl: href(String(APP_ID)),
  route: "store_api",
  fetchStep: "direct",
  fetchedAt: CHANGED,
  apiSellable: true,
  sourceRef: `steam:${APP_ID}`,
};
const amount = {
  currency: "USD",
  exponent: 2,
  initialMinor: 2499,
  finalMinor: 1249,
  discountPercent: 50,
};
const change = (observedAt: string, price: typeof amount | null = amount) => ({
  observedAt,
  fetched_at: observedAt,
  checked_ago_seconds: (Date.parse(NOW) - Date.parse(observedAt)) / 1000,
  status: price ? "priced" : "no_price",
  price,
  provenance: { ...provenance, fetchedAt: observedAt },
});
const history = {
  store: "steam",
  productId: String(APP_ID),
  region: "us",
  changes: [
    change(CHANGED),
    change("2026-12-01T00:00:00.000Z", null),
    change("2026-11-29T00:00:00.000Z", { ...amount, finalMinor: 0 }),
    ...[28, 27, 26, 25, 24].map((day) =>
      change(`2026-11-${day}T00:00:00.000Z`, { ...amount, finalMinor: 2000 + day }),
    ),
  ],
  next: Date.parse("2026-11-24T00:00:00.000Z"),
};
const latest = {
  ...priced({}),
  price: amount,
  changedAt: CHANGED,
  fetched_at: CHANGED,
  checked_ago_seconds: 0,
  lows: null,
  provenance,
};

function pricePage({
  historyReply = () => Response.json(history),
  quoteReply = () => latest as unknown,
}: {
  historyReply?: (signal: AbortSignal | null | undefined) => Response | Promise<Response>;
  quoteReply?: () => unknown;
} = {}) {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse(NOW));
  vi.spyOn(console, "info").mockImplementation(() => {});
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/history")) return historyReply(init?.signal);
    const productId = /\/prices\/steam\/(\d+)$/.exec(path)?.[1];
    return productId
      ? Response.json({
          store: "steam",
          productId,
          prices: [{ region: "us", ...((await quoteReply()) as object) }],
        })
      : Response.json({ data: remote });
  });
  const gda = gdaClient(env, { fetcher, timeoutMs: GDA_READ_TIMEOUT_MS });
  if (!gda) throw new Error("client expected");
  return { gda, fetcher };
}

describe("US Steam price history on game pages", () => {
  it("reuses one quote, requests one page and charts the same eight observations as the caption", async () => {
    const { gda, fetcher } = pricePage();
    const { game, prices } = await gdaGamePage(gda, page, 113112, "hades", APP_ID);
    expect(game.deals[0]?.amount).toBe(12.49);
    expect(game.deals[1]).toBe(humble);
    expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname).sort()).toEqual([
      "/v1/games/external/igdb/113112",
      `/v1/prices/steam/${APP_ID}`,
      `/v1/prices/steam/${APP_ID}/history`,
    ]);
    expect(fetcher).toHaveBeenLastCalledWith(
      `https://gda.example/v1/prices/steam/${APP_ID}/history?region=us&limit=8`,
      expect.objectContaining({
        redirect: "manual",
        headers: { authorization: `Bearer ${KEY}`, accept: "application/json" },
      }),
    );
    const steps = prices?.chart?.steps.replaceAll("\u00a0", " ").split("; ");
    expect(steps).toHaveLength(8);
    expect(steps?.slice(-4)).toEqual([
      "USD 20.28 from 2026-11-28",
      "USD 0.00 from 2026-11-29",
      "no price from 2026-12-01",
      "USD 12.49 from 2026-12-02",
    ]);
    expect(prices?.chart?.path.match(/M/g)).toHaveLength(2);
    expect(prices?.chart?.path).toMatch(/H[\d.]+M[\d.]+ [\d.]+H300$/);
  });

  it("charts a mapped game without catalog offers and shows a trailing no-price gap", async () => {
    const noPrice = { ...latest, status: "no_price", price: null };
    const { gda, fetcher } = pricePage({
      quoteReply: () => noPrice,
      historyReply: () =>
        Response.json({
          ...history,
          changes: [change(CHANGED, null), ...history.changes.slice(2)],
        }),
    });
    const { prices } = await gdaGamePage(gda, { ...page, deals: [] }, 113112, "hades", APP_ID);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(prices?.offers[0]?.statusText).toBe("Listed without a price");
    expect(prices?.chart?.steps).toMatch(/no price from 2026-12-02$/);
    expect(prices?.chart?.path).not.toMatch(/H300$/);
    expect(priceBlockOffers(prices)).toEqual([]);
  });

  it("reserves one quote slot and shares it even after the other quote slots are spent", async () => {
    const { gda, fetcher } = pricePage();
    const offers = [...Array.from({ length: 5 }, (_, i) => steam(String(i + 10))), ...page.deals];
    const { game, prices } = await gdaGamePage(
      gda,
      { ...page, deals: offers },
      113112,
      "hades",
      APP_ID,
    );
    expect(fetcher).toHaveBeenCalledTimes(GDA_READ_DEAL_LIMIT + 2);
    expect(game.deals[4]).toBe(offers[4]);
    expect(game.deals[5]?.amount).toBe(12.49);
    expect(prices?.chart).toBeTruthy();
  });

  it("keeps a catalog offer checked after the GDA quote and skips history", async () => {
    const { gda, fetcher } = pricePage();
    const offer = { ...steam(String(APP_ID)), observedAt: "2026-12-03T00:01:00.000Z" };
    const { game, prices } = await gdaGamePage(
      gda,
      { ...page, deals: [offer] },
      113112,
      "hades",
      APP_ID,
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(prices).toBeNull();
    expect(game.deals).toEqual([offer]);
  });

  it.each([
    ["empty", { ...history, changes: [] }],
    ["wrong product", { ...history, productId: "2" }],
    ["wrong store", { ...history, store: "gog" }],
    ["wrong region", { ...history, region: "gb" }],
    ["wrong currency", { ...history, changes: [change(CHANGED, { ...amount, currency: "CAD" })] }],
    ["non-USD exponent", { ...history, changes: [change(CHANGED, { ...amount, exponent: 3 })] }],
    ["invalid price", { ...history, changes: [change(CHANGED, { ...amount, finalMinor: -1 })] }],
    ["invalid date", { ...history, changes: [change("2026-02-31T00:00:00.000Z")] }],
    ["invalid order", { ...history, changes: [...history.changes].reverse() }],
    [
      "too many changes",
      { ...history, changes: [...history.changes, change("2026-11-23T00:00:00.000Z")] },
    ],
    ["stale state", { ...history, changes: [{ ...change(CHANGED, null), status: "stale" }] }],
    [
      "old history for an identical price",
      { ...history, changes: [change("2026-11-29T00:00:00.000Z")] },
    ],
    [
      "price disagrees with quote",
      { ...history, changes: [change(CHANGED, { ...amount, finalMinor: 1999 })] },
    ],
  ])("skips %s history without hiding verified offers", async (_label, payload) => {
    const { gda, fetcher } = pricePage({ historyReply: () => Response.json(payload) });
    const { game, prices } = await gdaGamePage(gda, page, 113112, "hades", APP_ID);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(prices).toBeNull();
    expect(game.deals).toEqual([expect.objectContaining({ amount: 12.49 }), humble]);
  });

  it.each([302, 401, 404, 429, 503])("preserves offers after a history HTTP %s", async (status) => {
    const { gda, fetcher } = pricePage({ historyReply: () => new Response(null, { status }) });
    const { game, prices } = await gdaGamePage(gda, page, 113112, "hades", APP_ID);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(prices).toBeNull();
    expect(game.deals).toEqual([expect.objectContaining({ amount: 12.49 }), humble]);
  });

  it("spends no history request without a mapping, a fresh quote and the feature flags", async () => {
    const { gda, fetcher } = pricePage({
      quoteReply: () => ({ ...latest, checkedAt: "2026-11-26T00:00:00.000Z" }),
    });
    expect(gdaClient({ ...env, GDA_ENABLED: "false" }, { fetcher })).toBeNull();
    const unmapped = await gdaGamePage(gda, page, 113112, "hades", null);
    const stale = await gdaGamePage(gda, page, 113112, "hades", APP_ID);
    expect(fetcher).toHaveBeenCalledTimes(4);
    for (const result of [unmapped, stale]) {
      expect(result.prices).toBeNull();
      expect(result.game.deals).toEqual(page.deals);
    }
  });

  it("gives history only the remaining page deadline even if its fetch ignores abort", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    let historySignal: AbortSignal | null | undefined;
    const { gda, fetcher } = pricePage({
      quoteReply: () => new Promise((resolve) => setTimeout(() => resolve(latest), 650)),
      historyReply: (signal) => {
        historySignal = signal;
        return new Promise(() => {});
      },
    });
    const result = gdaGamePage(gda, page, 113112, "hades", APP_ID);
    await vi.advanceTimersByTimeAsync(GDA_READ_TIMEOUT_MS - 1);
    expect(historySignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(historySignal?.aborted).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(3);
    await expect(result).resolves.toMatchObject({
      prices: null,
      game: { deals: [{ amount: 12.49 }, humble] },
    });
  });
});
