import { afterEach, describe, expect, it, vi } from "vitest";
import * as delivery from "../src/games/alert-delivery";
import type { GdaClient, GdaPrice } from "../src/games/gda";

const { alertDeliveryDue, alertMessage, deliverPriceAlerts, discordDm, usSteamCents } = delivery;
const NOW = Date.parse("2026-12-03T12:00:00Z");
const APP = "https://togetherweown.com";
const env = {
  ACCOUNT_GAME_LISTS_ENABLED: "true",
  ACCOUNT_PRICE_ALERTS_ENABLED: "true",
  IGDB_GAMES_ENABLED: "true",
  STEAM_LINKING_ENABLED: "true",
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
const alert = (memberId: string) => ({ memberId, belowCents: 2000, email: false, setAt: "t" });
const storeWith = (claims: Record<number, delivery.Claimed[]>, due = [1, 2, 3, 4]) => ({
  dueGames: vi.fn(async () => due.map(game)),
  claim: vi.fn(async (igdbId: number) => claims[igdbId] ?? []),
  restore: vi.fn(async (_igdbId: number, _alert: delivery.Claimed) => {}),
});

afterEach(() => vi.restoreAllMocks());

describe("price alert delivery", () => {
  it("runs only with the alert flag, a bot token and on the first cron of the hour", () => {
    expect(alertDeliveryDue(env, NOW)).toBe(true);
    expect(alertDeliveryDue(env, NOW + 600_000)).toBe(false);
    expect(alertDeliveryDue({ ...env, ACCOUNT_PRICE_ALERTS_ENABLED: undefined }, NOW)).toBe(false);
    expect(alertDeliveryDue({ ...env, ACCOUNT_GAME_LISTS_ENABLED: "1" }, NOW)).toBe(false);
    expect(alertDeliveryDue({ ...env, DISCORD_BOT_TOKEN: " " }, NOW)).toBe(false);
  });

  it("uses only a fresh, priced USD Steam quote", async () => {
    const gda = gdaWith({
      "1": priced(1499),
      "2": priced(1499, "CAD"),
      "3": priced(1499, "USD", "2026-11-29T11:00:00Z"),
      "4": priced(1499, "USD", "2026-12-03T13:00:00Z"),
      "5": { region: "us", status: "no_price", price: null },
    });
    expect(await usSteamCents(gda, "1", NOW)).toBe(1499);
    for (const app of ["2", "3", "4", "5", "6"])
      expect(await usSteamCents(gda, app, NOW)).toBeNull();
    expect(gda.steamPrices).toHaveBeenCalledWith("1", "us");
  });

  it("writes a DM that links the game and the profile, under Discord's length limit", () => {
    const fired = (n: number) => ({
      ...game(n),
      ...alert("m"),
      name: "N".repeat(200),
      priceCents: 1999,
    });
    const one = alertMessage([{ ...fired(1), name: "Hades II" }], APP);
    expect(one).toContain(`- Hades II is $19.99 on Steam (your alert: $20.00) ${APP}/games/g1`);
    expect(one).toContain(
      `now off. Set or manage alerts on your profile: ${APP}/profile#account-games`,
    );
    const many = alertMessage([...Array(12).keys()].map(fired), APP);
    expect(many.length).toBeLessThanOrEqual(2000);
    expect(many).toContain("- and 4 more");
  });

  it("opens a DM channel, sends without mentions and classifies failures", async () => {
    const calls: [string, RequestInit][] = [];
    const discord = (status: number) =>
      (async (url: string, init: RequestInit) => {
        calls.push([url, init]);
        const channel = url.endsWith("/users/@me/channels");
        return new Response(JSON.stringify({ id: "123" }), { status: channel ? 200 : status });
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
    expect(await discordDm("tok", discord(403))("42", "hi")).toBe("refused");
    expect(await discordDm("tok", discord(429))("42", "hi")).toBe("retry");
    expect(await discordDm("tok", discord(502))("42", "hi")).toBe("retry");
    const down = (async () => Promise.reject(new TypeError("network"))) as unknown as typeof fetch;
    expect(await discordDm("tok", down)("42", "hi")).toBe("retry");
  });

  it("claims matched alerts, sends one DM per member, then puts back the rest after a retry", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const store = storeWith(
      { 1: [alert("a"), alert("b")], 2: [alert("a")], 3: [alert("c")], 5: [alert("d")] },
      [1, 2, 3, 4, 5],
    );
    const gda = gdaWith({
      "10": priced(1500),
      "20": priced(900),
      "30": priced(100),
      "50": priced(100),
    });
    const outcomes: Record<string, delivery.DmOutcome> = { a: "sent", b: "refused", c: "retry" };
    const dm = vi.fn(async (member: string, _content: string) => outcomes[member] ?? "sent");
    const tally = await deliverPriceAlerts({ store, gda, dm, appUrl: APP, now: NOW });
    expect(store.dueGames).toHaveBeenCalledWith(delivery.ALERT_GAMES_PER_RUN);
    expect(store.claim.mock.calls.map(String)).toEqual(["1,1500", "2,900", "3,100", "5,100"]);
    // a gets one DM for both games; d is never sent after c's retry.
    expect(dm.mock.calls.map(([member]) => member)).toEqual(["a", "b", "c"]);
    expect(dm.mock.calls[0]?.[1]).toMatch(/Game 1 .*\n- Game 2 /);
    expect(store.restore.mock.calls.map(([id, a]) => `${id}:${a.memberId}`)).toEqual([
      "3:c",
      "5:d",
    ]);
    const counts = { games: 5, priced: 4, fired: 5, sent: 1, refused: 1, restored: 2, failed: 0 };
    expect(tally).toEqual(counts);
    const logged = JSON.stringify(info.mock.calls);
    for (const secret of ['"a"', "Game", "1500"]) expect(logged).not.toContain(secret);
    store.dueGames.mockRejectedValueOnce(new Error("db down"));
    expect((await deliverPriceAlerts({ store, gda, dm, appUrl: APP, now: NOW })).failed).toBe(1);
  });
});
