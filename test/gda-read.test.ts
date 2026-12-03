import { afterEach, describe, expect, it, vi } from "vitest";
import { type GdaGame, type GdaSteamPrices, gdaClient } from "../src/games/gda";
import { GDA_READ_DEAL_LIMIT, gdaDeals, gdaGamePage } from "../src/games/gda-read";

const KEY = "gda_test_abcdefghijklmnop_fixturesecret";
const env = { GDA_ENABLED: "true", GDA_API_URL: "https://gda.example", GDA_API_KEY: KEY };
const remote: GdaGame = {
  id: "game-1",
  slug: "game-0b7c",
  external_ids: { igdb: ["113112"] },
  display: {
    name: "Hades",
    metadata: { first_release_date: 1600300800, genres: ["Roguelike"], platforms: [] },
  },
};
const priced = (appId: string, finalMinor: number, currency = "USD"): GdaSteamPrices => ({
  store: "steam",
  productId: appId,
  prices: [
    {
      region: "us",
      status: "priced",
      price: { currency, exponent: 2, initialMinor: 2499, finalMinor },
    },
  ],
});
const steam = (appId: string, amount = 19.99) => ({
  id: appId,
  store: "Steam",
  href: `https://store.steampowered.com/app/${appId}/`,
  currency: "USD",
  amount,
  price: `USD ${amount}`,
});
const humble = { ...steam("1"), store: "Humble Bundle", href: "https://www.humblebundle.com/x" };
const local = {
  name: "Hades",
  genres: ["Action"],
  platforms: ["PC"],
  releaseDate: null,
  community: { members: 3 },
  deals: [steam("1145360"), humble],
};

type Reply = (path: string) => Response | Promise<Response>;
function client(reply: Reply, timeoutMs?: number) {
  const fetcher = vi.fn<typeof fetch>(async (url) => reply(new URL(String(url)).pathname));
  const gda = gdaClient(env, { fetcher, timeoutMs });
  if (!gda) throw new Error("client expected");
  return { gda, fetcher };
}
const found: Reply = (path) => {
  const appId = /^\/v1\/prices\/steam\/(\d+)$/.exec(path)?.[1];
  return appId ? Response.json(priced(appId, 1249)) : Response.json({ data: remote });
};

let info: ReturnType<typeof vi.spyOn>;
afterEach(() => vi.restoreAllMocks());
const quiet = () => {
  info = vi.spyOn(console, "info").mockImplementation(() => {});
};

describe("GDA read path", () => {
  it("serves GDA fields and Steam prices, keeping local values GDA lacks", async () => {
    quiet();
    const { gda, fetcher } = client(found);
    const page = await gdaGamePage(gda, local, 113112, "hades");
    expect(page).toMatchObject({
      name: "Hades",
      genres: ["Roguelike"],
      platforms: ["PC"],
      releaseDate: "2020-09-17",
      community: { members: 3 },
    });
    expect(page.deals[0]).toMatchObject({ amount: 12.49, price: "USD\u00a012.49" });
    expect(page.deals[1]).toBe(humble);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const [record] = info.mock.calls[0] ?? [];
    expect(record).toEqual({
      event: "gda_read",
      slug: "hades",
      game: ["genres", "platforms", "releaseDate"],
      deals: { finalMinor: 1 },
    });
    expect(JSON.stringify(info.mock.calls)).not.toContain(KEY);
  });

  it("falls back to the catalog on failure, timeout, free games and other currencies", async () => {
    quiet();
    const failing = client(() => new Response("nope", { status: 503 }));
    await expect(gdaGamePage(failing.gda, local, 113112, "hades")).resolves.toEqual(local);
    const hung = client(() => new Promise<Response>(() => {}), 5);
    await expect(gdaDeals(hung.gda, local.deals)).resolves.toEqual(local.deals);
    expect(info.mock.calls.at(-1)?.[0]).toMatchObject({ deals: { timeout: 1 } });

    const free: GdaSteamPrices = {
      store: "steam",
      productId: "2",
      prices: [{ region: "us", status: "no_price", price: null }],
    };
    const odd = client((path) =>
      path.endsWith("/1") ? Response.json(priced("1", 999, "EUR")) : Response.json(free),
    );
    const deals = [steam("1"), steam("2", 0)];
    await expect(gdaDeals(odd.gda, deals)).resolves.toEqual(deals);
    expect(info.mock.calls.at(-1)?.[0]).toMatchObject({
      deals: { currency: 1, free_no_price: 1 },
    });
  });

  it("bounds GDA lookups per page", async () => {
    quiet();
    const { gda, fetcher } = client(found);
    const many = Array.from({ length: GDA_READ_DEAL_LIMIT + 5 }, (_, i) => steam(String(i + 1)));
    const served = await gdaDeals(gda, many);
    expect(fetcher).toHaveBeenCalledTimes(GDA_READ_DEAL_LIMIT);
    expect(served.filter((deal) => deal.amount === 12.49)).toHaveLength(GDA_READ_DEAL_LIMIT);
    expect(served.at(-1)).toBe(many.at(-1));
  });
});
