import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GDA_BATCH_MAX,
  type GdaGame,
  type GdaRegion,
  type GdaSteamPrices,
  gdaClient,
} from "../src/games/gda";

import { gdaGameId, gdaRankCredit, gdaRankResponse } from "./fixtures/gda-rank";

const KEY = "gda_test_abcdefghijklmnop_fixturesecret";
const env = { GDA_ENABLED: "true", GDA_API_URL: "https://gda.example", GDA_API_KEY: KEY };
const NOW = Date.parse("2026-12-03T00:00:00Z");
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

afterEach(() => vi.restoreAllMocks());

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

  it("keeps the longer cooldown when concurrent reads return different limits", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(NOW);
    const twoSeconds = { "retry-after": "2" };
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "10" } }))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: twoSeconds }))
      .mockResolvedValueOnce(new Response(null, { status: 503, headers: twoSeconds }))
      .mockResolvedValueOnce(Response.json(prices));
    const client = gdaClient(env, { fetcher, cooldown: { until: 0 } });
    expect(
      await Promise.all([client?.gameByIgdbId(113112), client?.steamPrices("1145360", "us")]),
    ).toEqual([
      { ok: false, reason: "limited", status: 429 },
      { ok: false, reason: "limited", status: 429 },
    ]);

    clock.mockReturnValue(NOW + 9_999);
    expect(await client?.steamPrices("1145360", "us")).toEqual({ ok: false, reason: "limited" });
    expect(fetcher).toHaveBeenCalledTimes(2);
    clock.mockReturnValue(NOW + 10_000);
    expect(await client?.steamPrices("1145360", "us")).toEqual({
      ok: false,
      reason: "upstream",
      status: 503,
    });
    expect(await client?.steamPrices("1145360", "us")).toEqual({ ok: true, data: prices });
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  const eaPlay = {
    service: "ea-play",
    region: "US",
    platform: "pc",
    plan: "ea-play",
    igdb_id: "113112",
  };

  it("fails subscription reads closed during a rate-limit cooldown", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "10" } }));
    const client = gdaClient(env, { fetcher, cooldown: { until: 0 } });
    await client?.steamPrices("1145360", "us");
    expect(await client?.subscriptionGameIds("ps-plus")).toEqual({ ok: false, reason: "limited" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("follows US membership cursors and deduplicates base EA Play games across pages", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [eaPlay], next: "page_2" }))
      .mockResolvedValueOnce(
        Response.json({
          data: [
            eaPlay,
            { ...eaPlay, plan: "ea-play-pro", igdb_id: "42" },
            { ...eaPlay, platform: "future", igdb_id: "43" },
          ],
          next: null,
        }),
      );
    const result = await gdaClient(env, { fetcher })?.subscriptionGameIds("ea-play");
    expect(result).toEqual({ ok: true, data: [113112] });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      "https://gda.example/v1/subscriptions/ea-play/games?region=US",
      "https://gda.example/v1/subscriptions/ea-play/games?region=US&cursor=page_2",
    ]);
  });

  it("admits one metered fill per service and reuses the result for 60 seconds", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(10_000);
    try {
      let finish!: (response: Response) => void;
      const body = () => Response.json({ data: [eaPlay], next: null });
      const fetcher = vi
        .fn<typeof fetch>()
        .mockReturnValueOnce(
          new Promise((resolve) => {
            finish = resolve;
          }),
        )
        .mockImplementation(async () => body());
      const request = () => gdaClient(env, { fetcher })?.subscriptionGameIds("ea-play");
      const first = request();
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
      expect(await request()).toEqual({ ok: false, reason: "busy" });
      finish(body());
      expect(await first).toEqual({ ok: true, data: [113112] });
      expect(await request()).toEqual(await first);
      expect(fetcher).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(70_000);
      expect(await request()).toEqual(await first);
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    [{ ...eaPlay, region: "GB" }, null],
    [{ ...eaPlay, platform: 5 }, null],
    [{ ...eaPlay, igdb_id: "2147483648" }, null],
    [eaPlay, "page_2"],
  ])(
    "rejects malformed or repeated continuation pages without returning partial IDs",
    async (row, next) => {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ data: [eaPlay], next: "page_2" }))
        .mockResolvedValueOnce(Response.json({ data: [row], next }));
      expect(await gdaClient(env, { fetcher })?.subscriptionGameIds("ea-play")).toEqual({
        ok: false,
        reason: "invalid",
      });
      expect(fetcher).toHaveBeenCalledTimes(2);
    },
  );

  it("gets the keyed Global blend and validates both identities, freshness and credit", async () => {
    const now = Date.now();
    const valid = gdaRankResponse(new Date(now - 3_600_000).toISOString());
    const { data } = valid;
    const changed = (global: object) => ({ ...valid, data: { ...data, global } });
    const otherId = "b0f54d2e-6da2-4a2a-a283-9d62e74b4d04";
    const invalid = [
      { ...valid, data: { ...data, game_id: otherId } },
      changed({ ...data.global, game_id: otherId }),
      changed({ ...data.global, rank: 1_001 }),
      changed({ ...data.global, rank: 0 }),
      changed({ ...data.global, rank: 2.5 }),
      changed({ ...data.global, as_of: "yesterday" }),
      gdaRankResponse(new Date(now - 3 * 3_600_000 - 1).toISOString()),
      gdaRankResponse(new Date(now + 3_600_000).toISOString()),
      { ...valid, attribution: undefined },
      { ...valid, attribution: { global: { ...gdaRankCredit, label: KEY } } },
    ];
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(valid));
    fetcher.mockResolvedValueOnce(
      Response.json({
        ...valid,
        data: { ...data, global: null, ranking: { rank: 4 }, charts: [{ rank: 3 }] },
      }),
    );
    for (const body of invalid) fetcher.mockResolvedValueOnce(Response.json(body));
    const client = gdaClient(env, { fetcher });

    expect(await client?.gameGlobalRank(gdaGameId, 800)).toEqual({
      ok: true,
      data: {
        rank: 12,
        observedAt: data.global.as_of,
        source: "Game Data API",
        notice: gdaRankCredit.notice,
      },
    });
    expect(await client?.gameGlobalRank(gdaGameId, 800)).toEqual({ ok: true, data: null });
    for (const _ of invalid) {
      expect(await client?.gameGlobalRank(gdaGameId, 800)).toEqual({
        ok: false,
        reason: "invalid",
      });
    }
    expect(await client?.gameGlobalRank("../steam/620", 800)).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(fetcher).toHaveBeenCalledTimes(invalid.length + 2);
    expect(fetcher).toHaveBeenNthCalledWith(
      1,
      `https://gda.example/v1/games/${gdaGameId}/rank`,
      expect.objectContaining({
        redirect: "manual",
        headers: { authorization: `Bearer ${KEY}`, accept: "application/json" },
      }),
    );
  });

  describe("Steam batch lookup", () => {
    const untracked = { store: "steam", productId: "620", prices: null, error: "not_tracked" };
    const batch = (items: unknown[], extra: object = {}) =>
      Response.json({ store: "steam", region: "us", items, ...extra });

    it.each([
      ["integer seconds", "12", 12_000],
      ["HTTP date", new Date(NOW + 17_000).toUTCString(), 17_000],
      ["RFC 850 date", "Thursday, 03-Dec-26 00:00:19 GMT", 19_000],
      ["asctime date", "Thu Dec  3 00:00:23 2026", 23_000],
      ["oversized wait", "9".repeat(350), 60_000],
      ["missing header", null, 5_000],
      ["malformed header", "2026-12-03T00:00:30Z", 5_000],
      ["impossible asctime date", "Thu Dec 32 00:00:23 2026", 5_000],
      ["past date", new Date(NOW - 1_000).toUTCString(), 5_000],
      ["zero seconds", "0", 5_000],
    ] as const)("shares a batch 429 cooldown with single reads for %s", async (_, header, wait) => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(NOW);
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response(null, { status: 429, headers: header ? { "retry-after": header } : {} }),
        )
        .mockResolvedValueOnce(batch([prices]));
      const options = { fetcher, cooldown: { until: 0 } };
      const batchClient = gdaClient(env, options);
      const result = await batchClient?.steamPricesBatch(["1145360"], "us");
      expect(result).toEqual({ ok: false, reason: "limited", status: 429 });
      expect(JSON.stringify(result)).not.toContain(KEY);

      clock.mockReturnValue(NOW + wait - 1);
      const singleClient = gdaClient(env, options);
      expect(await singleClient?.steamPrices("1145360", "us")).toEqual({
        ok: false,
        reason: "limited",
      });
      expect(await batchClient?.steamPricesBatch(["1145360"], "us")).toEqual({
        ok: false,
        reason: "limited",
      });
      expect(fetcher).toHaveBeenCalledTimes(1);

      clock.mockReturnValue(NOW + wait);
      expect(await batchClient?.steamPricesBatch(["1145360"], "us")).toEqual({
        ok: true,
        data: new Map([["1145360", prices]]),
      });
      expect(fetcher).toHaveBeenCalledTimes(2);
    });

    it("sends one keyed request for distinct ids and maps each to prices or null", async () => {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(batch([prices, untracked]));
      const client = gdaClient(env, { fetcher });
      const result = await client?.steamPricesBatch(["1145360", "620", "1145360"], "us");
      expect(result).toEqual({
        ok: true,
        data: new Map([
          ["1145360", prices],
          ["620", null],
        ]),
      });
      const [url, init] = fetcher.mock.calls[0] ?? [];
      expect(url).toBe("https://gda.example/v1/prices/steam?ids=1145360,620&region=us");
      expect(init).toMatchObject({
        redirect: "manual",
        headers: { authorization: `Bearer ${KEY}` },
      });
      expect(JSON.stringify([...(result?.ok ? result.data : [])])).not.toContain(KEY);
    });

    it("rejects inverted Steam amounts in single and batch replies", async () => {
      const inverted: GdaSteamPrices = {
        ...prices,
        productId: "620",
        prices: [{ region: "us", status: "priced", price: { ...usd, finalMinor: 2500 } }],
      };
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json(inverted))
        .mockResolvedValueOnce(batch([prices, inverted]));
      const client = gdaClient(env, { fetcher });
      const invalid = { ok: false, reason: "invalid" };
      expect(await client?.steamPrices("620", "us")).toEqual(invalid);
      expect(await client?.steamPricesBatch(["1145360", "620"], "us")).toEqual(invalid);
    });

    it.each([
      { initialMinor: 2499, finalMinor: 1249 },
      { initialMinor: 2499, finalMinor: 2499 },
      { initialMinor: 2499, finalMinor: 0 },
      { initialMinor: 0, finalMinor: 0 },
    ])("accepts Steam amounts $initialMinor → $finalMinor in both lookups", async (amount) => {
      const reply: GdaSteamPrices = {
        ...prices,
        prices: [{ region: "us", status: "priced", price: { ...usd, ...amount } }],
      };
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json(reply))
        .mockResolvedValueOnce(batch([reply]));
      const client = gdaClient(env, { fetcher });
      expect(await client?.steamPrices(reply.productId, "us")).toEqual({ ok: true, data: reply });
      expect(await client?.steamPricesBatch([reply.productId], "us")).toEqual({
        ok: true,
        data: new Map([[reply.productId, reply]]),
      });
    });

    it("accepts 100 distinct ids and refuses more, none, or a bad id without a request", async () => {
      const ids = Array.from({ length: GDA_BATCH_MAX + 1 }, (_, i) => String(i + 1));
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          batch(ids.slice(0, GDA_BATCH_MAX).map((id) => ({ ...untracked, productId: id }))),
        );
      const client = gdaClient(env, { fetcher });
      const full = await client?.steamPricesBatch(ids.slice(0, GDA_BATCH_MAX), "us");
      expect(full?.ok && full.data.size).toBe(GDA_BATCH_MAX);
      for (const bad of [ids, [], ["0"], ["1", "0x1"], ["1,2"]]) {
        expect(await client?.steamPricesBatch(bad, "us")).toEqual({ ok: false, reason: "invalid" });
      }
      expect(await client?.steamPricesBatch(["1"], "xx" as GdaRegion)).toEqual({
        ok: false,
        reason: "invalid",
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it("rejects 200s that break the batch contract", async () => {
      const bodies = [
        batch([prices, untracked], { region: "gb" }),
        batch([prices, untracked], { store: "epic" }),
        batch([prices]),
        batch([untracked, prices]),
        batch([prices, { ...untracked, error: "invalid_product_id" }]),
        batch([prices, { ...untracked, error: undefined }]),
        batch([{ ...prices, prices: [] }, untracked]),
        batch([prices, untracked, { ...untracked, productId: "570" }]),
        batch([{ ...prices, error: "not_tracked" }, untracked]),
        batch([prices, untracked], { next: null }),
        Response.json({ store: "steam", region: "us" }),
        batch([{ ...prices, padding: "x".repeat(300 * 1024) }, untracked]),
      ];
      const fetcher = vi.fn<typeof fetch>();
      for (const body of bodies) fetcher.mockResolvedValueOnce(body);
      const client = gdaClient(env, { fetcher });
      for (const _ of bodies) {
        expect(await client?.steamPricesBatch(["1145360", "620"], "us")).toEqual({
          ok: false,
          reason: "invalid",
        });
      }
    });

    it("maps HTTP and transport failures to fixed labels", async () => {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(null, { status: 400 }))
        .mockResolvedValueOnce(new Response(null, { status: 429 }))
        .mockRejectedValueOnce(new TypeError(KEY));
      const client = gdaClient(env, { fetcher });
      const results = [];
      for (let i = 0; i < 3; i++) results.push(await client?.steamPricesBatch(["620"], "us"));
      expect(JSON.stringify(results)).not.toContain(KEY);
      expect(results.map((r) => (r?.ok ? "ok" : r?.reason)).join()).toBe(
        "upstream,limited,network",
      );
      const stalled = gdaClient(env, { fetcher: () => new Promise(() => {}), timeoutMs: 20 });
      expect(await stalled?.steamPricesBatch(["620"], "us")).toEqual({
        ok: false,
        reason: "timeout",
      });
    });
  });
});
