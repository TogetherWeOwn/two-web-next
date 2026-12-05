import { afterEach, describe, expect, it, vi } from "vitest";
import { type GdaGame, type GdaPrice, gdaClient } from "../src/games/gda";
import {
  GDA_READ_DEAL_LIMIT,
  GDA_READ_TIMEOUT_MS,
  gdaDeals,
  gdaGamePage,
} from "../src/games/gda-read";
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
afterEach(() => vi.restoreAllMocks());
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
    const { game: served } = await gdaGamePage(gda, page, 113112, "hades", false);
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
    const { game: served } = await gdaGamePage(
      client(undefined, far).gda,
      page,
      113112,
      "hades",
      false,
    );
    expect(served).toMatchObject({ releaseDate: null, deals: [{ amount: 12.49 }, humble] });
  });

  it("keeps the displayed catalog offer when GDA returns inverted Steam amounts", async () => {
    const offer = { ...steam("1145360"), price: "USD 19.99" };
    const { gda } = client(() => priced({ finalMinor: 2500 }));
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(NOW));

    expect(await gdaDeals(gda, [offer])).toEqual([offer]);
    expect(lastLog()).toMatchObject({ deals: { invalid: 1 } });
    const { game } = await gdaGamePage(gda, { ...page, deals: [offer] }, 113112, "hades", false);
    expect(game.deals).toEqual([offer]);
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
      const gda = gdaClient(env, { fetcher, deadline: performance.now() + GDA_READ_TIMEOUT_MS });
      if (!gda) throw new Error("client expected");
      const served = gdaGamePage(gda, { ...page, deals: [] }, 113112, "hades", true);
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
      expect(await gda.gameGlobalRank(gdaGameId)).toEqual({ ok: false, reason: "timeout" });
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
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
      false,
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
