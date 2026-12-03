import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ALERT_GAMES_PER_RUN,
  alertDeliveryDue,
  alertMessage,
  type Claimed,
  deliverPriceAlerts,
  discordDm,
  type DueGame,
  type Fired,
  usSteamCents,
} from "../src/games/alert-delivery";
import type { GdaClient, GdaPrice } from "../src/games/gda";

const NOW = Date.parse("2026-12-03T12:00:00Z");
const APP = "https://togetherweown.com";
const env = {
  ACCOUNT_GAME_LISTS_ENABLED: "true",
  ACCOUNT_PRICE_ALERTS_ENABLED: "true",
  IGDB_GAMES_ENABLED: "true",
  STEAM_LINKING_ENABLED: "true",
  DISCORD_BOT_TOKEN: "bot",
  APP_URL: APP,
};
const priced = (finalMinor: number, extra: Partial<{ currency: string; checkedAt: string }> = {}) =>
  ({
    region: "us",
    status: "priced",
    checkedAt: extra.checkedAt ?? "2026-12-03T11:00:00Z",
    price: { currency: extra.currency ?? "USD", exponent: 2, initialMinor: 5999, finalMinor },
  }) as GdaPrice;
const gdaWith = (byApp: Record<string, GdaPrice | "fail">): GdaClient => ({
  gameByIgdbId: vi.fn(),
  steamPrices: vi.fn(async (appId: string) => {
    const entry = byApp[appId];
    if (!entry || entry === "fail") return { ok: false as const, reason: "upstream" as const };
    return {
      ok: true as const,
      data: { store: "steam" as const, productId: appId, prices: [entry] },
    };
  }),
});
const game = (igdbId: number): DueGame => ({
  igdbId,
  slug: `game-${igdbId}`,
  name: `Game ${igdbId}`,
  steamAppId: String(igdbId * 10),
});
const claimed = (memberId: string, belowCents = 2000): Claimed => ({
  memberId,
  belowCents,
  email: false,
  setAt: "2026-12-01 10:00:00.123456+00",
});

afterEach(() => vi.restoreAllMocks());

describe("price alert delivery", () => {
  it("runs only with the alert flag, a bot token and on the first cron of the hour", () => {
    const at = (iso: string) => Date.parse(iso);
    expect(alertDeliveryDue(env, at("2026-12-03T12:00:00Z"))).toBe(true);
    expect(alertDeliveryDue(env, at("2026-12-03T12:10:00Z"))).toBe(false);
    const off = { ...env, ACCOUNT_PRICE_ALERTS_ENABLED: undefined };
    expect(alertDeliveryDue(off, at("2026-12-03T12:00:00Z"))).toBe(false);
    expect(alertDeliveryDue({ ...env, ACCOUNT_GAME_LISTS_ENABLED: "1" }, NOW)).toBe(false);
    expect(alertDeliveryDue({ ...env, DISCORD_BOT_TOKEN: " " }, NOW)).toBe(false);
  });

  it("uses only a fresh USD Steam quote", async () => {
    const gda = gdaWith({
      "1": priced(1499),
      "2": priced(1499, { currency: "CAD" }),
      "3": priced(1499, { checkedAt: "2026-11-29T11:00:00Z" }),
      "4": priced(1499, { checkedAt: "2026-12-03T13:00:00Z" }),
      "5": { region: "us", status: "no_price", price: null },
      "6": "fail",
    });
    expect(await usSteamCents(gda, "1", NOW)).toBe(1499);
    for (const app of ["2", "3", "4", "5", "6", "7"])
      expect(await usSteamCents(gda, app, NOW)).toBeNull();
    expect(gda.steamPrices).toHaveBeenCalledWith("1", "us");
  });

  it("writes a short DM that links the game and the profile and caps its length", () => {
    const fired = (n: number): Fired => ({
      ...game(n),
      ...claimed("m"),
      name: "N".repeat(200),
      slug: "s".repeat(55),
      priceCents: 1999,
    });
    const one = alertMessage([{ ...fired(1), name: "Hades II" }], APP);
    expect(one).toContain("- Hades II is $19.99 on Steam (your alert: $20.00)");
    expect(one).toContain(`${APP}/profile#account-games`);
    expect(one).toContain("now off");
    const many = alertMessage(
      Array.from({ length: 12 }, (_, i) => fired(i)),
      APP,
    );
    expect(many.length).toBeLessThanOrEqual(2000);
    expect(many).toContain("and 4 more");
  });

  it("opens a DM channel, sends without mentions and classifies failures", async () => {
    const calls: [string, RequestInit | undefined][] = [];
    const reply = (status: number, body: unknown = {}) =>
      vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        calls.push([String(url), init]);
        const ok = String(url).endsWith("/users/@me/channels") ? 200 : status;
        return new Response(JSON.stringify(ok === 200 ? { id: "123", ...(body as object) } : {}), {
          status: ok,
        });
      }) as unknown as typeof fetch;
    expect(await discordDm("tok", reply(200))("42", "hi")).toBe("sent");
    expect(calls[0]?.[0]).toBe("https://discord.com/api/v10/users/@me/channels");
    expect(JSON.parse(String(calls[0]?.[1]?.body))).toEqual({ recipient_id: "42" });
    expect(new Headers(calls[0]?.[1]?.headers).get("authorization")).toBe("Bot tok");
    expect(calls[1]?.[0]).toBe("https://discord.com/api/v10/channels/123/messages");
    expect(JSON.parse(String(calls[1]?.[1]?.body))).toEqual({
      content: "hi",
      allowed_mentions: { parse: [] },
    });
    expect(await discordDm("tok", reply(403))("42", "hi")).toBe("refused");
    expect(await discordDm("tok", reply(429))("42", "hi")).toBe("retry");
    expect(await discordDm("tok", reply(502))("42", "hi")).toBe("retry");
    const down = vi.fn(async () => {
      throw new TypeError("network");
    }) as unknown as typeof fetch;
    expect(await discordDm("tok", down)("42", "hi")).toBe("retry");
  });

  it("claims matched alerts, sends one DM per member and puts back alerts after a retry", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const claims: Record<number, Claimed[]> = {
      1: [claimed("a"), claimed("b")],
      2: [claimed("a")],
      3: [claimed("c")],
    };
    const store = {
      dueGames: vi.fn(async () => [game(1), game(2), game(3), game(4)]),
      claim: vi.fn(async (igdbId: number) => claims[igdbId] ?? []),
      restore: vi.fn(async () => {}),
    };
    const gda = gdaWith({ "10": priced(1500), "20": priced(900), "30": priced(100), "40": "fail" });
    const outcomes: Record<string, "sent" | "refused" | "retry"> = {
      a: "sent",
      b: "refused",
      c: "retry",
    };
    const dm = vi.fn(async (member: string, _content: string) => outcomes[member] ?? "sent");
    const tally = await deliverPriceAlerts({ store, gda, dm, appUrl: APP, now: NOW });
    expect(store.dueGames).toHaveBeenCalledWith(ALERT_GAMES_PER_RUN);
    expect(store.claim.mock.calls).toEqual([
      [1, 1500],
      [2, 900],
      [3, 100],
    ]);
    expect(dm.mock.calls.map(([member]) => member)).toEqual(["a", "b", "c"]);
    expect(dm.mock.calls[0]?.[1]).toContain("Game 1");
    expect(dm.mock.calls[0]?.[1]).toContain("Game 2");
    expect(store.restore).toHaveBeenCalledWith(3, expect.objectContaining({ memberId: "c" }));
    expect(tally).toEqual({
      games: 4,
      priced: 3,
      fired: 4,
      sent: 1,
      refused: 1,
      restored: 1,
      failed: 0,
    });
    // Logs carry counts only: no member, game or price.
    const logged = JSON.stringify(info.mock.calls);
    for (const secret of ['"a"', "Game 1", "1500"]) expect(logged).not.toContain(secret);
  });

  it("stops sending after a retry and never throws", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const store = {
      dueGames: vi.fn(async () => [game(1)]),
      claim: vi.fn(async () => [claimed("a"), claimed("b")]),
      restore: vi.fn(async () => {}),
    };
    const dm = vi.fn(async () => "retry" as const);
    const gda = gdaWith({ "10": priced(100) });
    const tally = await deliverPriceAlerts({ store, gda, dm, appUrl: APP, now: NOW });
    expect(dm).toHaveBeenCalledTimes(1);
    expect(tally.restored).toBe(2);
    store.dueGames.mockRejectedValueOnce(new Error("db down"));
    expect((await deliverPriceAlerts({ store, gda, dm, appUrl: APP, now: NOW })).failed).toBe(1);
  });
});
