import { afterEach, describe, expect, it, vi } from "vitest";
import { type GdaGame, type GdaPrice, gdaClient } from "../src/games/gda";
import {
  GDA_READ_DEAL_LIMIT,
  GDA_READ_TIMEOUT_MS,
  gdaDeals,
  gdaGamePage,
} from "../src/games/gda-read";
import { priceBlockOffers } from "../src/games/price-block";
import { APP_ID, CHANGED, CHECKED, change, history, latest } from "./fixtures/gda-steam-history";

const KEY = "gda_test_abcdefghijklmnop_fixturesecret";
const env = { GDA_ENABLED: "true", GDA_API_URL: "https://gda.example", GDA_API_KEY: KEY };
const meta = { first_release_date: 1600300800, genres: ["Roguelike"], platforms: [] };
const remote: GdaGame = {
  id: "game-1",
  slug: "game-0b7c",
  external_ids: { igdb: ["113112"] },
  display: { name: "Hades", metadata: meta },
};
const NOW = CHECKED;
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
type HistoryReply = (signal?: AbortSignal | null) => Response | Promise<Response>;
function client(
  reply: (appId: string) => unknown = () => priced(),
  game = remote,
  ms?: number,
  historyReply?: HistoryReply,
) {
  info = vi.spyOn(console, "info").mockImplementation(() => {});
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (historyReply && path.endsWith("/history")) return historyReply(init?.signal);
    const appId = /\/prices\/steam\/(\d+)$/.exec(path)?.[1];
    if (!appId) return Response.json({ data: game });
    const entry = await reply(appId);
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

function pricePage(
  historyReply: HistoryReply = () => Response.json(history),
  quote = latest as unknown,
) {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse(NOW));
  return client(() => quote, remote, GDA_READ_TIMEOUT_MS, historyReply);
}

describe("US Steam price history on game pages", () => {
  const noPrice = { ...latest, status: "no_price", price: null };

  it("shares the mapped quote and charts the same eight observations as the caption", async () => {
    const { gda, fetcher } = pricePage();
    const { game, prices } = await gdaGamePage(gda, page, 113112, "hades", APP_ID);
    expect(game.deals).toEqual([expect.objectContaining({ amount: 12.49 }), humble]);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(fetcher.mock.calls.at(-1)?.[0]).toBe(
      `${env.GDA_API_URL}/v1/prices/steam/${APP_ID}/history?region=us&limit=8`,
    );
    const steps = prices?.chart?.steps.replaceAll("\u00a0", " ").split("; ");
    expect(steps).toHaveLength(8);
    expect(steps?.slice(-3)).toEqual([
      "USD 0.00 from 2026-11-29",
      "no price from 2026-12-01",
      "USD 12.49 from 2026-12-02",
    ]);
    expect(prices?.chart?.path.match(/M/g)).toHaveLength(2);
  });

  it("charts a trailing no-price gap on a mapped game without catalog offers", async () => {
    const changes = [change(CHANGED, null), ...history.changes.slice(2)];
    const { gda, fetcher } = pricePage(() => Response.json({ ...history, changes }), noPrice);
    const { prices } = await gdaGamePage(gda, { ...page, deals: [] }, 113112, "hades", APP_ID);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(prices?.chart?.steps).toMatch(/no price from 2026-12-02$/);
    expect(prices?.chart?.path).not.toMatch(/H300$/);
    expect(priceBlockOffers(prices)).toEqual([]);
  });

  it("limits the other quotes while still serving the mapped one", async () => {
    const { gda, fetcher } = pricePage();
    const deals = [...Array.from({ length: 5 }, (_, i) => steam(String(i + 10))), ...page.deals];
    const { game } = await gdaGamePage(gda, { ...page, deals }, 113112, "hades", APP_ID);
    expect(fetcher).toHaveBeenCalledTimes(GDA_READ_DEAL_LIMIT + 2);
    expect(game.deals[4]).toBe(deals[4]);
    expect(game.deals[5]?.amount).toBe(12.49);
  });

  const withChanges = (...changes: ReturnType<typeof change>[]) => ({ ...history, changes });

  it.each([
    ["empty", withChanges()],
    ["wrong product", { ...history, productId: "2" }],
    ["wrong store", { ...history, store: "gog" }],
    ["wrong region", { ...history, region: "gb" }],
    [
      "wrong currency",
      withChanges({ ...change(CHANGED), price: { ...latest.price, currency: "CAD" } }),
    ],
    [
      "wrong exponent",
      withChanges({ ...change(CHANGED), price: { ...latest.price, exponent: 3 } }),
    ],
    ["invalid price", withChanges(change(CHANGED, -1))],
    ["invalid date", withChanges(change("2026-02-31T00:00:00.000Z"))],
    ["invalid order", withChanges(...[...history.changes].reverse())],
    ["oversized page", withChanges(...history.changes, change("2026-11-23T00:00:00.000Z"))],
    ["stale state", withChanges({ ...change(CHANGED, null), status: "stale" })],
    ["old matching price", withChanges(change("2026-11-29T00:00:00.000Z"))],
    ["price mismatch", withChanges(change(CHANGED, 1999))],
    ...[302, 401, 404, 429, 503].map((status) => [`HTTP ${status}`, status] as const),
  ] as const)("preserves verified offers after unusable history (%s)", async (_label, payload) => {
    const { gda } = pricePage(() =>
      typeof payload === "number"
        ? new Response(null, { status: payload })
        : Response.json(payload),
    );
    const { game, prices } = await gdaGamePage(gda, page, 113112, "hades", APP_ID);
    expect(prices).toBeNull();
    expect(game.deals).toEqual([expect.objectContaining({ amount: 12.49 }), humble]);
  });

  it.each([
    [null, latest, page.deals, 12.49],
    [APP_ID, noPrice, page.deals, 19.99],
    [APP_ID, { ...latest, checkedAt: "2026-11-26T00:00:00.000Z" }, page.deals, 19.99],
    [APP_ID, latest, [{ ...steam(String(APP_ID)), observedAt: "2026-12-03T00:01:00.000Z" }], 19.99],
  ] as const)(
    "skips history without a mapping or a usable quote (%s)",
    async (id, quote, deals, amount) => {
      const { gda, fetcher } = pricePage(undefined, quote);
      const { game, prices } = await gdaGamePage(gda, { ...page, deals }, 113112, "hades", id);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(prices).toBeNull();
      expect(game.deals[0]?.amount).toBe(amount);
    },
  );

  it("gives a hanging history fetch only the remaining page deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const slowQuote = new Promise((resolve) => setTimeout(() => resolve(latest), 650));
    const reply = vi.fn<HistoryReply>(() => new Promise(() => {}));
    const { gda } = pricePage(reply, slowQuote);
    const result = gdaGamePage(gda, page, 113112, "hades", APP_ID);
    await vi.advanceTimersByTimeAsync(GDA_READ_TIMEOUT_MS - 1);
    expect(reply.mock.calls[0]?.[0]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(reply.mock.calls[0]?.[0]?.aborted).toBe(true);
    await expect(result).resolves.toMatchObject({
      prices: null,
      game: { deals: [{ amount: 12.49 }, humble] },
    });
  });
});
