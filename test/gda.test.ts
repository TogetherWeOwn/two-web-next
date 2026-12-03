import { describe, expect, it, vi } from "vitest";
import { type GdaGame, type GdaSteamPrices, gdaClient } from "../src/games/gda";

const KEY = "gda_test_abcdefghijklmnop_fixturesecret";
const env = { GDA_ENABLED: "true", GDA_API_URL: "https://gda.example", GDA_API_KEY: KEY };
const meta = { first_release_date: 1600300800, genres: ["Rogue", "Action"], platforms: ["PC"] };
const game: GdaGame = {
  id: "game-1",
  slug: "game-0b7c",
  external_ids: { igdb: ["113112"] },
  display: { name: "Hades", metadata: meta },
};
const usd = { currency: "USD", exponent: 2, initialMinor: 2499, finalMinor: 1249 };
const prices: GdaSteamPrices = {
  store: "steam",
  productId: "1145360",
  prices: [{ region: "us", status: "priced", price: usd }],
};
const reasons = async (client: ReturnType<typeof gdaClient>, call: "game" | "price", n: number) => {
  const results = [];
  for (let i = 0; i < n; i++) {
    results.push(
      await (call === "game" ? client?.gameByIgdbId(113112) : client?.steamPrices("1145360", "us")),
    );
  }
  expect(JSON.stringify(results)).not.toContain(KEY);
  return results.map((result) => (result?.ok ? "ok" : result?.reason)).join();
};

describe("Game Data API client", () => {
  it("stays off without the exact flag, a key or an https URL", () => {
    for (const partial of [
      { ...env, GDA_ENABLED: "1" },
      { ...env, GDA_API_KEY: undefined },
      { ...env, GDA_API_URL: "http://gda.example" },
      { ...env, GDA_API_URL: "not a url" },
    ]) {
      expect(gdaClient(partial, { fetcher: vi.fn() })).toBeNull();
    }
  });

  it("looks up by IGDB id and Steam app with the bearer key", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: game }))
      .mockResolvedValueOnce(Response.json(prices));
    const client = gdaClient(env, { fetcher });
    expect(await client?.gameByIgdbId(113112)).toEqual({ ok: true, data: game });
    expect(await client?.steamPrices("1145360", "us")).toEqual({ ok: true, data: prices });
    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect(url).toBe("https://gda.example/v1/games/external/igdb/113112?view=display");
    expect(init).toMatchObject({ redirect: "manual", headers: { authorization: `Bearer ${KEY}` } });
    expect(fetcher.mock.calls[1]?.[0]).toBe(
      "https://gda.example/v1/prices/steam/1145360?region=us",
    );
  });

  it("maps failures to fixed labels without throwing or leaking the key", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 307, headers: { location: "/x" } }))
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockRejectedValueOnce(new TypeError(KEY))
      .mockResolvedValueOnce(new Response("x".repeat(300 * 1024)));
    const client = gdaClient(env, { fetcher });
    expect(await reasons(client, "game", 5)).toBe("moved,limited,unauthorized,network,invalid");
    expect(await client?.steamPrices("0x1", "us")).toEqual({ ok: false, reason: "invalid" });
    expect(fetcher).toHaveBeenCalledTimes(5);
  });

  it("rejects 200s that break the contract for either endpoint", async () => {
    const { slug: _, ...noSlug } = game;
    const games = [
      noSlug,
      { ...game, external_ids: { igdb: 42 } },
      { ...game, display: { metadata: { genres: "Action" } } },
      { ...game, display: null },
      { ...game, external_ids: { igdb: ["42"] } },
    ];
    const priced = prices.prices[0];
    const badPrices = [
      { ...prices, store: undefined },
      { ...prices, productId: "1" },
      { ...prices, prices: [{ ...priced, region: "gb" }] },
      { ...prices, prices: [{ ...priced, price: null }] },
      { ...prices, prices: [{ ...priced, price: { ...usd, initialMinor: undefined } }] },
      { ...prices, prices: [] },
      { ...prices, prices: [priced, priced] },
    ];
    const gameFetch = vi.fn<typeof fetch>();
    for (const body of games) gameFetch.mockResolvedValueOnce(Response.json({ data: body }));
    expect(await reasons(gdaClient(env, { fetcher: gameFetch }), "game", 5)).toBe(
      "invalid,invalid,invalid,invalid,invalid",
    );
    const priceFetch = vi.fn<typeof fetch>();
    for (const body of badPrices) priceFetch.mockResolvedValueOnce(Response.json(body));
    expect(await reasons(gdaClient(env, { fetcher: priceFetch }), "price", 7)).toBe(
      "invalid,invalid,invalid,invalid,invalid,invalid,invalid",
    );
  });

  it("settles at the deadline even when the transport or body ignores the signal", async () => {
    const stalledBody: typeof fetch = async () => new Response(new ReadableStream());
    const stalledFetch: typeof fetch = () => new Promise(() => {});
    for (const fetcher of [stalledBody, stalledFetch]) {
      const client = gdaClient(env, { fetcher, timeoutMs: 20 });
      expect(await client?.steamPrices("1145360", "us")).toEqual({ ok: false, reason: "timeout" });
    }
  });
});
