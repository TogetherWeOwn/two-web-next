import { afterEach, describe, expect, it, vi } from "vitest";
import type * as delivery from "../src/games/alert-delivery";
import * as send from "../src/games/alert-send";
import type { GdaClient, GdaPrice } from "../src/games/gda";

const { alertDeliveryDue, deliverPriceAlerts, discordDm } = send;
const NOW = Date.parse("2026-12-03T12:00:00Z");
const APP = "https://togetherweown.com";
const on = "true";
const env = {
  ACCOUNT_GAME_LISTS_ENABLED: on,
  ACCOUNT_PRICE_ALERTS_ENABLED: on,
  IGDB_GAMES_ENABLED: on,
  STEAM_LINKING_ENABLED: on,
  DISCORD_BOT_TOKEN: "bot",
};
const priced = (finalMinor: number, currency = "USD", checkedAt = "2026-12-03T11:00:00Z") =>
  ({
    region: "us",
    status: "priced",
    checkedAt,
    price: { currency, exponent: 2, initialMinor: 5999, finalMinor },
  }) as GdaPrice;
const gdaWith = (byApp: Record<string, GdaPrice>): GdaClient => ({
  gameByIgdbId: vi.fn(),
  steamPrices: vi.fn(async (appId: string) => {
    const entry = byApp[appId];
    if (!entry) return { ok: false as const, reason: "upstream" as const };
    return {
      ok: true as const,
      data: { store: "steam" as const, productId: appId, prices: [entry] },
    };
  }),
});
const game = (id: number) => ({
  igdbId: id,
  slug: `g${id}`,
  name: `Game ${id}`,
  steamAppId: `${id}0`,
});
const fired = (id: number): delivery.Fired => ({ ...game(id), belowCents: 2000, priceCents: 1999 });
type Send = (f: delivery.Fired[]) => Promise<delivery.Fired[] | null>;
/** A store whose members each have alerts on the given games; records what was cleared. */
const storeWith = (alerts: Record<string, number[]>) => {
  const cleared: string[] = [];
  return {
    cleared,
    dueGames: vi.fn(async () => [1, 2, 3].map(game)),
    dueMembers: vi.fn(async (_q: delivery.Quote[], _limit: number) => Object.keys(alerts)),
    deliver: vi.fn(async (member: string, _q: delivery.Quote[], sendTo: Send) => {
      const used = await sendTo((alerts[member] ?? []).map(fired));
      for (const f of used ?? []) cleared.push(`${member}:${f.igdbId}`);
      return used ? used.length : null;
    }),
  };
};

afterEach(() => vi.restoreAllMocks());

describe("price alert delivery", () => {
  it("runs only with the alert flag, a bot token and on the first cron of the hour", () => {
    expect(alertDeliveryDue(env, NOW)).toBe(true);
    expect(alertDeliveryDue(env, NOW + 600_000)).toBe(false);
    expect(alertDeliveryDue({ ...env, ACCOUNT_PRICE_ALERTS_ENABLED: undefined }, NOW)).toBe(false);
    expect(alertDeliveryDue({ ...env, ACCOUNT_GAME_LISTS_ENABLED: "1" }, NOW)).toBe(false);
    expect(alertDeliveryDue({ ...env, DISCORD_BOT_TOKEN: " " }, NOW)).toBe(false);
  });

  it("opens a DM channel, sends without mentions and classifies failures", async () => {
    const calls: [string, RequestInit][] = [];
    const discord = (status: number, code?: number) =>
      (async (url: string, init: RequestInit) => {
        calls.push([url, init]);
        const channel = url.endsWith("/users/@me/channels");
        return new Response(JSON.stringify({ id: "123", code }), {
          status: channel ? 200 : status,
        });
      }) as unknown as typeof fetch;
    expect(await discordDm("tok", discord(200))("42", "hi")).toBe("sent");
    expect(calls.map(([url, init]) => [url, JSON.parse(String(init.body))])).toEqual([
      ["https://discord.com/api/v10/users/@me/channels", { recipient_id: "42" }],
      [
        "https://discord.com/api/v10/channels/123/messages",
        { content: "hi", allowed_mentions: { parse: [] } },
      ],
    ]);
    expect(new Headers(calls[0]?.[1].headers).get("authorization")).toBe("Bot tok");
    expect(calls.map(([, init]) => init.redirect)).toEqual(["manual", "manual"]);
    expect(await discordDm("tok", discord(403, 50007))("42", "hi")).toBe("refused");
    // Recipient-specific refusals keep the alert and let the run go on.
    expect(await discordDm("tok", discord(403))("42", "hi")).toBe("skip");
    expect(await discordDm("tok", discord(400, 50278))("42", "hi")).toBe("skip");
    for (const status of [307, 401, 429, 502])
      expect(await discordDm("tok", discord(status))("42", "hi")).toBe("retry");
    // A rate limit whose body never finishes is still a rate limit.
    const stalled = (async (url: string) =>
      url.endsWith("/channels")
        ? new Response(JSON.stringify({ id: "1" }))
        : new Response(new ReadableStream(), { status: 429 })) as unknown as typeof fetch;
    expect(await discordDm("tok", stalled)("42", "hi")).toBe("retry");
    const down = (async () => Promise.reject(new TypeError("network"))) as unknown as typeof fetch;
    expect(await discordDm("tok", down)("42", "hi")).toBe("retry");
    const lost = (async (url: string) =>
      url.endsWith("/channels")
        ? new Response(JSON.stringify({ id: "1" }))
        : Promise.reject(new Error("timeout"))) as unknown as typeof fetch;
    expect(await discordDm("tok", lost)("42", "hi")).toBe("unknown");
  });

  it("sends one DM per member, clears only what it sent and stops at the first retry", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const store = storeWith({ a: [1, 2], b: [1], e: [2], c: [3], d: [1] });
    const gda = gdaWith({ "10": priced(1500), "20": priced(900) });
    const outcomes: Record<string, send.DmOutcome> = {
      a: "sent",
      b: "refused",
      e: "skip",
      c: "retry",
    };
    const dm = vi.fn(async (member: string, _content: string) => outcomes[member] ?? "sent");
    const clock = () => NOW;
    const tally = await deliverPriceAlerts({ store, gda, dm, appUrl: APP, now: NOW, clock });
    expect(store.dueGames).toHaveBeenCalledWith(send.ALERT_GAMES_PER_RUN);
    const quotes = [
      { igdbId: 1, steamAppId: "10", cents: 1500 },
      { igdbId: 2, steamAppId: "20", cents: 900 },
    ];
    expect(store.dueMembers).toHaveBeenCalledWith(quotes, send.ALERT_MEMBERS_PER_RUN);
    expect(dm.mock.calls.map(([member]) => member)).toEqual(["a", "b", "e", "c"]);
    expect(dm.mock.calls[0]?.[1]).toMatch(/Game 1 .*\n- Game 2 /);
    expect(store.cleared).toEqual(["a:1", "a:2", "b:1"]);
    const counts = { members: 4, fired: 3, sent: 1, refused: 1, skip: 1, retry: 1 };
    expect(tally).toMatchObject(counts);
    const logged = JSON.stringify(info.mock.calls);
    for (const secret of ['"a"', "Game", "1500"]) expect(logged).not.toContain(secret);
    store.dueGames.mockRejectedValueOnce(new Error("db down"));
    expect(
      (await deliverPriceAlerts({ store, gda, dm, appUrl: APP, now: NOW, clock })).failed,
    ).toBe(1);
    // Near the end of the budget, no new member starts; the rest wait for the next run.
    const late = storeWith({ a: [1], b: [1] });
    let t = NOW;
    const slow = vi.fn(async () => {
      t = NOW + send.ALERT_RUN_BUDGET_MS - 10_000;
      return "sent" as const;
    });
    const run = { store: late, gda, dm: slow, appUrl: APP, now: NOW, clock: () => t };
    expect((await deliverPriceAlerts(run)).members).toBe(1);
  });
});
