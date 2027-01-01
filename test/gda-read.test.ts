import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../src/db";
import { readDealsHub } from "../src/games/deals-hub";
import { env as siteEnv } from "./helpers/member-data";
import { DEALS_EDGE_FILL, dealsEdgeDocumentTtl } from "../src/deals-edge-policy";
import { GDA_BATCH_MAX, type GdaGame, type GdaPrice, gdaClient } from "../src/games/gda";
import {
  discoveryDealCards,
  GDA_READ_TIMEOUT_MS,
  gdaDeals,
  gdaGamePage,
  gdaReadClient,
} from "../src/games/gda-read";
import { priceBlockOffers } from "../src/games/price-block";
import { APP_ID, CHANGED, CHECKED, change, history, latest } from "./fixtures/gda-steam-history";

import { gdaGameId } from "./fixtures/gda-rank";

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
beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse(NOW));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
type HistoryReply = (signal?: AbortSignal | null) => Response | Promise<Response>;
function client(
  reply: (appId: string, region: string) => unknown = () => priced(),
  game = remote,
  ms?: number,
  historyReply?: HistoryReply,
) {
  info = vi.spyOn(console, "info").mockImplementation(() => {});
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    const { pathname, searchParams } = new URL(String(url));
    if (historyReply && pathname.endsWith("/history")) return historyReply(init?.signal);
    if (pathname.startsWith("/v1/games/")) return Response.json({ data: game });
    const single = /\/prices\/steam\/(\d+)$/.exec(pathname)?.[1];
    if (single) {
      const entry = await reply(single, "us");
      if (entry === "hang") return new Promise<Response>(() => {});
      if (entry === "down") return new Response("", { status: 503 });
      return Response.json({
        store: "steam",
        productId: single,
        prices: [{ region: "us", ...(entry as object) }],
      });
    }
    if (pathname !== "/v1/prices/steam") return new Response(null, { status: 404 });
    const appIds = (searchParams.get("ids") ?? "").split(",");
    const region = searchParams.get("region") ?? "";
    const replies = await Promise.all(appIds.map((id) => reply(id, region)));
    if (replies.includes("hang")) return new Promise<Response>(() => {});
    if (replies.includes("down")) return new Response(null, { status: 503 });
    const items = appIds.map((productId, i) => ({
      store: "steam",
      productId,
      ...(replies[i] === null
        ? { prices: null, error: "not_tracked" }
        : { prices: [{ region, ...(replies[i] as object) }] }),
    }));
    return Response.json({ store: "steam", region, items });
  });
  const gda = gdaClient(env, { fetcher, timeoutMs: ms });
  if (!gda) throw new Error("client expected");
  return { gda, fetcher };
}
const lastLog = () => info.mock.calls.at(-1)?.[0];
const hoursAgo = (hours: number) => new Date(Date.parse(NOW) - hours * 3_600_000).toISOString();

describe("GDA read path", () => {
  it("makes serial low refills share one GDA deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const { fetcher } = client(async () => {
      await new Promise((resolve) => setTimeout(resolve, 450));
      return priced();
    });
    vi.stubGlobal("fetch", fetcher);
    const rows = Array.from({ length: 101 }, (_, index) => ({
      id: String(index + 1),
      name: "Steam",
      enabled: true,
      storeKey: "steam",
      network: "steam",
      linkMethod: "none",
      productHosts: ["store.steampowered.com"],
      product_url: href(String(index + 1)),
      currency: "USD",
      price_minor: 1999,
      historical_low_cents: 1999,
      is_historical_low: true,
      observed_at: base.observedAt,
      valid_until: claims.validUntil,
    }));
    const execute = vi
      .fn()
      .mockResolvedValueOnce(rows.slice(0, 100))
      .mockResolvedValueOnce(rows.slice(100));
    const bindings = { ...siteEnv, ...env, ADMIN_DB: { execute } as unknown as Db };
    const pending = readDealsHub(
      bindings,
      { route: "/deals", requestId: undefined },
      undefined,
      undefined,
      false,
      true,
    ).then(({ deals }) => ({ elapsed: performance.now(), ids: deals.map(({ id }) => id) }));
    await vi.advanceTimersByTimeAsync(900);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(await pending).toEqual({ elapsed: GDA_READ_TIMEOUT_MS, ids: ["101"] });
    expect(fetcher.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
  });

  it("uses a single official Steam batch for discovery prices and recorded lows", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(NOW));
    const offer = (id: string) => ({
      ...steam(id),
      slug: `game-${id}`,
      game: `Game ${id}`,
      coverUrl: null,
      sponsored: false,
      historicalLowMinor: null,
    });
    const lows = {
      currency: "USD",
      allTime: { since: "2026-12-02T00:00Z", sinceExact: true, finalMinor: 1249 },
    };
    const items = [
      ["1", { ...priced(), lows }],
      ["2", priced({ finalMinor: 0 })],
      ["3", priced({}, "2026-12-01T00:00Z")],
      ["4", priced({ finalMinor: 2499 })],
    ].map(([productId, entry]) => ({
      productId,
      store: "steam",
      prices: [{ region: "us", ...(entry as object) }],
    }));
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ store: "steam", region: "us", items }));
    const gda = gdaClient(env, { fetcher });
    if (!gda) throw new Error("client expected");
    const cards = await discoveryDealCards(gda, [
      ...["1", "2", "3", "4"].map(offer),
      { ...offer("5"), store: "Humble Bundle" },
    ]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[0]).toBe(
      "https://gda.example/v1/prices/steam?ids=1,2,3,4&region=us",
    );
    expect(
      cards.map(({ slug, price, free, recentLow }) => ({ slug, price, free, recentLow })),
    ).toEqual([
      { slug: "game-2", price: "USD\u00a00.00", free: true, recentLow: false },
      { slug: "game-1", price: "USD\u00a012.49", free: false, recentLow: true },
    ]);
  });

  it("keeps a discount on its shelf until a newer store check shows another price", async () => {
    const checkedAgo: Record<string, number> = { "1": 4, "2": 4, "3": 73 };
    const { gda } = client((appId) => priced({}, hoursAgo(checkedAgo[appId] ?? 0)));
    const offer = (id: string, amount: number) => ({
      ...steam(id, amount),
      observedAt: hoursAgo(0.1),
      slug: `game-${id}`,
      game: `Game ${id}`,
      coverUrl: null,
      sponsored: false,
      historicalLowMinor: null,
    });
    const cards = await discoveryDealCards(gda, [
      offer("1", 12.49),
      offer("2", 9.99),
      offer("3", 12.49),
    ]);
    expect(cards).toMatchObject([
      { slug: "game-1", price: "USD\u00a012.49", regularPrice: "USD\u00a024.99" },
    ]);
  });

  it.each([
    ["a fresh quote", 0],
    ["an older quote that still agrees", 4],
  ])("drops only the low claim our own record contradicts, on %s", async (_, checked) => {
    const lows = {
      currency: "USD",
      allTime: { since: hoursAgo(48), sinceExact: true, finalMinor: 1249 },
    };
    const { gda } = client(() => ({ ...priced({}, hoursAgo(checked)), lows }));
    const offer = (id: string, historicalLowMinor: number | null) => ({
      ...steam(id, 12.49),
      observedAt: hoursAgo(0.1),
      slug: `game-${id}`,
      game: `Game ${id}`,
      coverUrl: null,
      sponsored: false,
      historicalLowMinor,
    });
    const cards = await discoveryDealCards(gda, [
      offer("1", 499),
      offer("2", 1248),
      offer("3", 1249),
      offer("4", null),
      { ...offer("5", 499), slug: "game-3", store: "Humble Bundle", href: humble.href },
      { ...offer("6", 499), slug: "game-3", currency: "EUR" },
    ]);
    const sale = { price: "USD\u00a012.49", regularPrice: "USD\u00a024.99" };
    expect(cards).toMatchObject([
      { slug: "game-1", ...sale, recentLow: false },
      { slug: "game-2", ...sale, recentLow: false },
      { slug: "game-3", ...sale, recentLow: true },
      { slug: "game-4", ...sale, recentLow: true },
    ]);
    expect(cards).toHaveLength(4);
  });

  it("compares our recorded low with the quoted price when the store check is behind", async () => {
    const lows = {
      currency: "USD",
      allTime: { since: "2026-12-02T00:00Z", sinceExact: true, finalMinor: 1249 },
    };
    const { gda } = client(() => ({ ...priced(), lows }));
    const offer = (id: string, amount: number, historicalLowMinor: number) => ({
      ...steam(id, amount),
      isHistoricalLow: Math.round(amount * 100) === historicalLowMinor,
      slug: `game-${id}`,
      game: `Game ${id}`,
      coverUrl: null,
      sponsored: false,
      historicalLowMinor,
    });
    const cards = await discoveryDealCards(gda, [offer("1", 19.99, 1499), offer("2", 4.99, 499)]);
    expect(cards).toMatchObject([
      { slug: "game-1", price: "USD\u00a012.49", recentLow: true },
      { slug: "game-2", price: "USD\u00a012.49", recentLow: false },
    ]);
  });

  const refreshed = (over: object = {}) => ({
    ...steam("1", 12.49),
    price: "USD\u00a012.49",
    observedAt: hoursAgo(0.1),
    validUntil: hoursAgo(-0.4),
    slug: "hades",
    game: "Hades",
    coverUrl: null,
    sponsored: false,
    historicalLowMinor: null,
    ...over,
  });

  it("shows the discount /games shows on /deals after a newer store check agrees", async () => {
    const offer = refreshed();
    const { gda } = client(() => priced({}, hoursAgo(4)));

    expect(await gdaDeals(gda, [offer], "/deals")).toEqual({
      deals: [
        {
          ...offer,
          regularPrice: "USD\u00a024.99",
          percentOff: 50,
          discountUntil: offer.validUntil,
        },
      ],
      outcome: "upstream_success",
    });
    expect(await discoveryDealCards(gda, [offer])).toMatchObject([
      { price: offer.price, regularPrice: "USD\u00a024.99" },
    ]);
  });

  it.each<[string, object, object?]>([
    ["an older conflicting price", priced({ finalMinor: 999 }, hoursAgo(4))],
    ["a future check time", priced({}, hoursAgo(-0.1))],
    ["no check time", { ...priced(), checkedAt: undefined }],
    ["a check 72 hours old", priced({}, hoursAgo(72))],
    ["another currency", priced({ currency: "EUR" }, hoursAgo(4))],
    ["another exponent", priced({ exponent: 3 }, hoursAgo(4))],
    ["an expired store offer", priced({}, hoursAgo(4)), { validUntil: hoursAgo(0) }],
    ["another store", priced({}, hoursAgo(4)), { store: "Humble Bundle" }],
  ])("takes no discount on either page from %s", async (_case, entry, over) => {
    const offer = refreshed(over);
    const { gda } = client(() => entry);

    expect((await gdaDeals(gda, [offer], "/deals")).deals).toEqual([offer]);
    expect(await discoveryDealCards(gda, [offer])).toEqual([]);
  });

  it("takes no discount on either page from another Steam app's quote", async () => {
    const offer = refreshed();
    const { gda, fetcher } = client();
    const prices = [{ region: "us", ...priced({}, hoursAgo(4)) }];
    fetcher.mockImplementation(async () =>
      Response.json({
        store: "steam",
        region: "us",
        items: [{ store: "steam", productId: "2", prices }],
      }),
    );

    expect((await gdaDeals(gda, [offer], "/deals")).deals).toEqual([offer]);
    expect(await discoveryDealCards(gda, [offer])).toEqual([]);
  });

  it("lets only a newer quote end a sale, and keeps free offers", async () => {
    const serve = async (offer: ReturnType<typeof refreshed>, entry: object) =>
      (await gdaDeals(client(() => entry).gda, [offer], "/deals")).deals.map((deal) => ({
        price: deal.price,
        observedAt: deal.observedAt,
        discounted: Boolean(deal.regularPrice || deal.percentOff),
      }));
    const sale = refreshed();
    const free = refreshed({ amount: 0, price: "USD\u00a00.00" });
    const kept = ({ price, observedAt }: typeof sale) => [{ price, observedAt, discounted: false }];

    expect(await serve(sale, priced({ initialMinor: 1249 }))).toEqual([]);
    expect(await serve(sale, priced({ initialMinor: 1249 }, hoursAgo(4)))).toEqual(kept(sale));
    expect(await serve(free, priced({ finalMinor: 0 }, hoursAgo(4)))).toEqual(kept(free));
    expect(await serve(free, priced({}, hoursAgo(4)))).toEqual(kept(free));
  });

  it.each<[string, number, number, string | null, number | undefined]>([
    ["has an hour left", 3600, 3600, "60", 67],
    ["has 6.5 seconds left", 6.5, 3600, "5", 67],
    ["has half a second left", 0.5, 3600, null, 67],
    ["has expired", 0, 3600, "60", undefined],
    ["outlives the store offer", 30, 10, "9", 67],
  ])("caches /deals no longer than a discount whose older quote %s", async (...row) => {
    const [, quoteSeconds, offerSeconds, ttl, percentOff] = row;
    const inSeconds = (seconds: number) => hoursAgo(-seconds / 3600);
    const offer = refreshed({
      amount: 5,
      price: "USD\u00a05.00",
      validUntil: inSeconds(offerSeconds),
    });
    const checkedAt = inSeconds(quoteSeconds - 72 * 3600);
    const { gda } = client(() => priced({ initialMinor: 1500, finalMinor: 500 }, checkedAt));
    const { deals } = await gdaDeals(gda, [offer], "/deals");

    const { price, observedAt, validUntil, historicalLow, isHistoricalLow } = offer;
    expect(deals).toMatchObject([
      { price, observedAt, validUntil, historicalLow, isHistoricalLow },
    ]);
    expect(deals[0]?.percentOff).toBe(percentOff);
    for (const url of ["https://two.example/deals", "https://two.example/deals?store=steam"]) {
      const fill = new Request(url, { headers: { [DEALS_EDGE_FILL]: "1" } });
      expect(dealsEdgeDocumentTtl(fill, "https://two.example", deals)).toBe(ttl);
    }
  });

  it("reconciles low labels and discounts on both pages after one store refresh", async () => {
    const sale = "$12.49, was $24.99";
    const low = `${sale}, recent low`;
    const half = `${sale}, 50% off`;
    // Our price and recorded low, the API's price and its check's age in hours, then /games and /deals.
    // We rechecked every offer 6 minutes ago, and the API calls each of its prices a recent low.
    const cases: [string, number, number, number, number, string, string][] = [
      ["unchanged", 1249, 1249, 1249, 4, low, half],
      ["unchanged, once lower", 1249, 499, 1249, 4, sale, half],
      ["unchanged, once free", 1249, 0, 1249, 4, sale, half],
      ["risen", 1249, 999, 999, 4, "hidden", "$12.49"],
      ["fallen", 999, 999, 1249, 4, "hidden", "$9.99"],
      ["free", 0, 0, 0, 4, "$0.00, was $24.99, recent low", "$0.00"],
      ["now free", 0, 0, 1249, 4, "hidden", "$0.00"],
      ["no longer free", 1249, 0, 0, 4, "hidden", "$12.49"],
      ["newer quote", 1999, 1499, 1249, 0, low, half],
      ["newer quote, once lower", 1999, 499, 1249, 0, sale, half],
    ];
    const { gda } = client((appId) => {
      const [, , , finalMinor, age] = cases[Number(appId) - 1]!;
      const allTime = { since: hoursAgo(48), sinceExact: true, finalMinor };
      return { ...priced({ finalMinor }, hoursAgo(age)), lows: { currency: "USD", allTime } };
    });
    const offers = cases.map(([slug, minor, historicalLowMinor], i) => {
      const amount = minor / 100;
      const price = `USD\u00a0${amount.toFixed(2)}`;
      return refreshed({ slug, href: href(String(i + 1)), amount, price, historicalLowMinor });
    });
    const cards = await discoveryDealCards(gda, offers);
    const { deals } = await gdaDeals(gda, offers, "/deals");

    const show = (
      offer?: { price: string; regularPrice?: string | null },
      note?: string | false | null,
    ) =>
      offer
        ? [offer.price, offer.regularPrice && `was ${offer.regularPrice}`, note]
            .filter(Boolean)
            .join(", ")
            .replaceAll("USD\u00a0", "$")
        : "hidden";
    const shown = cases.map(([slug]) => {
      const card = cards.find((entry) => entry.slug === slug);
      const deal = deals.find((entry) => entry.slug === slug);
      return [
        slug,
        show(card, card?.recentLow && "recent low"),
        show(deal, deal?.percentOff ? `${deal.percentOff}% off` : null),
      ];
    });
    expect(shown).toEqual(cases.map(([slug, , , , , games, onDeals]) => [slug, games, onDeals]));
  });

  it("serves verified local offers on both pages until the cooldown expires", async () => {
    vi.useFakeTimers({ now: new Date(NOW) });
    const { fetcher } = client();
    fetcher.mockResolvedValueOnce(
      new Response(null, { status: 429, headers: { "retry-after": "2" } }),
    );
    vi.stubGlobal("fetch", fetcher);
    const dealsClient = gdaReadClient(env);
    const gamesClient = gdaReadClient(env);
    if (!dealsClient || !gamesClient) throw new Error("SSR clients expected");

    expect((await gdaDeals(dealsClient, page.deals, "/deals")).deals).toEqual(page.deals);
    await vi.advanceTimersByTimeAsync(1_999);
    expect((await gdaGamePage(gamesClient, page, 113112, "hades")).game).toEqual(page);
    expect(lastLog()).toMatchObject({ game: "limited", deals: { limited: 1 } });
    expect((await gdaDeals(dealsClient, page.deals, "/deals")).deals).toEqual(page.deals);
    expect(fetcher).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect((await gdaGamePage(gamesClient, page, 113112, "hades")).game).toMatchObject({
      genres: ["Roguelike"],
      deals: [{ amount: 12.49 }, humble],
    });
    expect((await gdaDeals(dealsClient, page.deals, "/deals")).deals).toMatchObject([
      { amount: 12.49 },
      humble,
    ]);
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it("keeps the 800 ms page deadline when the upstream transport stalls", async () => {
    vi.useFakeTimers({ now: new Date(NOW) });
    const fetcher = vi.fn<typeof fetch>(() => new Promise(() => {}));
    vi.stubGlobal("fetch", fetcher);
    vi.spyOn(console, "info").mockImplementation(() => {});
    const gda = gdaReadClient(env);
    if (!gda) throw new Error("SSR client expected");
    const settled = vi.fn();
    const served = gdaGamePage(gda, page, 113112, "hades").then(settled);
    await vi.advanceTimersByTimeAsync(799);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith({ game: page, prices: null, blended: null, offer: null });
    await served;
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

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
    expect(fetcher.mock.calls.map(([url]) => url)).toContain(
      "https://gda.example/v1/prices/steam?ids=1145360&region=us",
    );
    expect(lastLog()).toEqual({
      event: "gda_read",
      route: "/games/:slug",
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

    expect(await gdaDeals(gda, [offer], "/deals", "https://example.test/private")).toEqual({
      deals: [offer],
      outcome: "upstream_fallback",
    });
    expect(lastLog()).toEqual({
      event: "gda_read",
      route: "/deals",
      slug: null,
      game: null,
      deals: { invalid: 1 },
    });
    const served = await gdaGamePage(gda, { ...page, deals: [offer] }, 113112, "hades");
    expect(served.game.deals).toEqual([offer]);
    expect(lastLog()).toMatchObject({ deals: { invalid: 1 } });
  });

  it("gives the dependent rank request only the time left in the page deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const fetcher = vi.fn<typeof fetch>();
      fetcher.mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, GDA_READ_TIMEOUT_MS - 100));
        return Response.json({ data: { ...remote, id: gdaGameId } });
      });
      fetcher.mockImplementationOnce(() => new Promise(() => {}));
      const gda = gdaClient(env, { fetcher });
      if (!gda) throw new Error("client expected");
      const served = gdaGamePage(
        gda,
        { ...page, deals: [] },
        113112,
        "hades",
        null,
        undefined,
        true,
      );
      await vi.advanceTimersByTimeAsync(GDA_READ_TIMEOUT_MS - 100);
      expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
        "https://gda.example/v1/games/external/igdb/113112?view=display",
        `https://gda.example/v1/games/${gdaGameId}/rank`,
      ]);
      const signal = fetcher.mock.calls[1]?.[1]?.signal;
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      expect(signal?.aborted).toBe(true);
      expect(await served).toMatchObject({ game: { genres: ["Roguelike"] }, blended: null });
      expect(await gda.gameGlobalRank(gdaGameId, 0)).toEqual({ ok: false, reason: "timeout" });
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back per offer and drops sales GDA has seen end from /deals", async () => {
    const replies: Record<string, unknown> = {
      2: null,
      3: { status: "no_price", price: null },
      4: priced({ currency: "EUR" }),
      5: priced({ exponent: 3 }),
      6: priced({}, "2026-12-03T00:00:00.001Z"),
      7: priced({ initialMinor: 1999, finalMinor: 1999 }),
      8: priced(),
    };
    const deals = Object.keys(replies).map((id) => steam(id, id === "3" ? 0 : 19.99));
    const { gda } = client((id) => replies[id]);
    const { deals: served, outcome } = await gdaDeals(gda, deals, "/deals");
    expect(outcome).toBe("upstream_fallback");
    expect(served).toEqual([
      ...deals.slice(0, 5),
      expect.objectContaining({ id: "8", amount: 12.49 }),
    ]);
    expect(lastLog()).toMatchObject({
      deals: {
        not_found: 1,
        free_no_price: 1,
        currency: 1,
        exponent: 1,
        checkedAt: 1,
        ended: 1,
        finalMinor: 1,
      },
    });
    const { game } = await gdaGamePage(
      client((id) => replies[id]).gda,
      { ...page, deals: deals.slice(5, 6) },
      113112,
      "x",
    );
    expect(game.deals[0]).toMatchObject({ amount: 19.99, isHistoricalLow: true });
    const hung = client(() => "hang", remote, 5).gda;
    expect(await gdaDeals(hung, deals.slice(0, 1), "/deals")).toEqual({
      deals: deals.slice(0, 1),
      outcome: "upstream_fallback",
    });
  });

  it.each([
    ["after expiry", "2026-11-29T23:59:59.999Z"],
    ["at expiry", "2026-11-30T00:00:00.000Z"],
  ])("keeps local prices and low claims %s", async (_boundary, checkedAt) => {
    const deals = [steam("1"), steam("2")].map((deal) => ({
      ...deal,
      observedAt: "2026-11-29T00:00:00.000Z",
      price: "USD 19.99",
    }));
    const { gda } = client((id) => priced(id === "1" ? {} : { finalMinor: 2499 }, checkedAt));

    expect(await gdaDeals(gda, deals, "/deals")).toEqual({ deals, outcome: "upstream_fallback" });
    expect((await gdaGamePage(gda, { ...page, deals }, 113112, "hades")).game.deals).toEqual(deals);
  });

  it("replaces prices and drops ended sales from /deals just before expiry", async () => {
    const deals = [steam("1"), steam("2")].map((deal) => ({
      ...deal,
      observedAt: "2026-11-29T00:00:00.000Z",
    }));
    const checkedAt = "2026-11-30T00:00:00.001Z";
    const { gda } = client((id) => priced(id === "1" ? {} : { finalMinor: 2499 }, checkedAt));

    const discounted = {
      ...deals[0],
      amount: 12.49,
      price: "USD\u00a012.49",
      historicalLow: null,
      isHistoricalLow: false,
      observedAt: checkedAt,
      validUntil: "2026-12-03T00:00:00.001Z",
      regularPrice: "USD\u00a024.99",
      percentOff: 50,
    };
    expect(await gdaDeals(gda, deals, "/deals")).toEqual({
      deals: [discounted],
      outcome: "upstream_success",
      quoteChanges: [{ validUntil: "2026-12-03T00:00:00.001Z" }],
    });
    const { game } = await gdaGamePage(gda, { ...page, deals }, 113112, "hades");
    expect(game.deals[0]).toEqual(discounted);
    expect(game.deals[1]).toMatchObject({
      amount: 24.99,
      historicalLow: null,
      isHistoricalLow: false,
    });
  });

  it("keeps a valid zero-price Steam offer on /deals", async () => {
    const { gda } = client(() => priced({ initialMinor: 0, finalMinor: 0 }));
    const { deals: served } = await gdaDeals(gda, [steam("1145360")], "/deals");
    expect(served).toMatchObject([{ amount: 0, price: "USD 0.00", observedAt: NOW }]);
  });

  it("batches distinct app IDs by region and applies a shared quote to each original offer", async () => {
    const { gda, fetcher } = client((_, region) =>
      region === "de" ? priced({ currency: "EUR", finalMinor: 1399 }) : priced(),
    );
    const eur = { ...steam("20"), currency: "EUR" };
    const duplicate = { ...steam("20", 12.49), id: "duplicate" };
    const usd = steam("21");
    const aud = { ...steam("22"), currency: "AUD" };
    const invalid = { ...steam("23"), href: "https://example.test/app/23/" };
    const { deals: served } = await gdaDeals(
      gda,
      [steam("20"), eur, duplicate, humble, usd, aud, invalid],
      "/deals",
    );
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      "https://gda.example/v1/prices/steam?ids=20,21&region=us",
      "https://gda.example/v1/prices/steam?ids=20&region=de",
    ]);
    expect(served).toMatchObject([
      { amount: 12.49, historicalLow: null, isHistoricalLow: false },
      { amount: 13.99, currency: "EUR" },
      { id: "duplicate", amount: 12.49, historicalLow: "low", isHistoricalLow: true },
      humble,
      { amount: 12.49 },
      aud,
      invalid,
    ]);
  });

  it("keeps catalog offers in failed or timed-out regions and still applies healthy quotes", async () => {
    const gbp = { ...steam("21"), currency: "GBP" };
    const eur = { ...steam("22"), currency: "EUR" };
    const replies: Record<string, unknown> = { us: priced(), gb: "down", de: "hang" };
    const { gda, fetcher } = client((_, region) => replies[region], remote, 30);
    const { deals: served } = await gdaDeals(gda, [steam("20"), gbp, eur], "/deals");
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(served).toMatchObject([{ amount: 12.49 }, gbp, eur]);
    expect(lastLog()).toMatchObject({ deals: { finalMinor: 1, upstream: 1, timeout: 1 } });
  });

  it("prices a full catalog page in one batch when it uses one region", async () => {
    const { gda, fetcher } = client();
    const usd = Array.from({ length: GDA_BATCH_MAX }, (_, i) => steam(String(i + 1)));
    const { deals: served } = await gdaDeals(gda, usd, "/deals");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(served.filter((deal) => deal.amount === 12.49)).toHaveLength(GDA_BATCH_MAX);
    expect(served.at(-1)).toMatchObject({ id: String(GDA_BATCH_MAX), amount: 12.49 });
  });

  it("adds the quote's regular price and percent off only for a real sale", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(NOW));
    const offer = steam("1145360");
    const serve = async (amount: Amount, deals = [offer]) =>
      (await gdaGamePage(client(() => priced(amount)).gda, { ...page, deals }, 113112, "hades"))
        .game.deals[0];

    expect(await serve({})).toMatchObject({
      price: "USD\u00a012.49",
      regularPrice: "USD\u00a024.99",
      percentOff: 50,
    });
    expect(await serve({ initialMinor: 1249 })).toMatchObject({
      regularPrice: null,
      percentOff: null,
    });
    expect(await serve({ finalMinor: 0 })).toMatchObject({ regularPrice: null, percentOff: null });
    expect(await serve({ initialMinor: 1250, finalMinor: 1249 })).toMatchObject({
      percentOff: null,
    });
    const stale = steam("1145360");
    const { game: kept } = await gdaGamePage(
      client(() => "down").gda,
      { ...page, deals: [stale] },
      1,
      "h",
    );
    expect(kept.deals[0]).toBe(stale);
    expect(kept.deals[0]).not.toHaveProperty("regularPrice");
    const other = await serve({ currency: "EUR" });
    expect(other).toBe(offer);
    const old = await gdaDeals(
      client(() => priced({}, "2026-12-01T00:00:00.000Z")).gda,
      [offer],
      "/deals",
    );
    expect(old.deals[0]).toBe(offer);
    const wrong = await gdaDeals(client(() => priced({ exponent: 3 })).gda, [offer], "/deals");
    expect(wrong.deals[0]).toBe(offer);
  });

  it("rounds the percent off and never shows 100% for a paid offer", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(NOW));
    const serve = async (amount: Amount) =>
      (await gdaDeals(client(() => priced(amount)).gda, [steam("1145360")], "/deals")).deals[0];

    expect(await serve({ initialMinor: 1000, finalMinor: 995 })).toMatchObject({ percentOff: 1 });
    expect(await serve({ initialMinor: 299, finalMinor: 1 })).toMatchObject({
      price: "USD\u00a00.01",
      regularPrice: "USD\u00a02.99",
      percentOff: 99,
    });
    expect(await serve({})).toMatchObject({ regularPrice: "USD\u00a024.99", percentOff: 50 });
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

  it("charts the same eight observations as the caption", async () => {
    const { gda, fetcher } = pricePage();
    const { game, prices } = await gdaGamePage(gda, page, 113112, "hades", APP_ID);
    expect(game.deals).toEqual([expect.objectContaining({ amount: 12.49 }), humble]);
    expect(fetcher).toHaveBeenCalledTimes(4);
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
      expect(fetcher).toHaveBeenCalledTimes(id ? 3 : 2);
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
