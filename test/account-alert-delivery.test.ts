import { describe, expect, it, vi } from "vitest";
import * as delivery from "../src/games/alert-delivery";
import type { GdaClient, GdaPrice } from "../src/games/gda";

const { alertMessage, usSteamQuote } = delivery;
const NOW = Date.parse("2026-12-03T12:00:00Z");
const STOP = "https://togetherweown.com/alerts/stop?t=abc";
const priced = (finalMinor: number, currency = "USD", checkedAt = "2026-12-03T11:00:00Z") =>
  ({
    region: "us",
    status: "priced",
    checkedAt,
    price: { currency, exponent: 2, initialMinor: 5999, finalMinor },
  }) as GdaPrice;
const gdaWith = (byApp: Record<string, GdaPrice>): GdaClient => ({
  gameByIgdbId: vi.fn(),
  gameGlobalRank: vi.fn(),
  steamPrices: vi.fn(async (appId: string) => {
    const entry = byApp[appId];
    if (!entry) return { ok: false as const, reason: "upstream" as const };
    return {
      ok: true as const,
      data: { store: "steam" as const, productId: appId, prices: [entry] },
    };
  }),
  steamPricesBatch: vi.fn(),
  steamUsHistory: vi.fn(),
  subscriptionGameIds: vi.fn(),
  gamePrices: vi.fn(),
});
const game = (id: number) => ({
  igdbId: id,
  slug: `g${id}`,
  name: `Game ${id}`,
  steamAppId: `${id}0`,
});
const fired = (id: number): delivery.Fired => ({ ...game(id), priceCents: 1999 });

describe("price alert matching", () => {
  it("uses only a fresh, priced, in-range USD Steam quote", async () => {
    const gda = gdaWith({
      "1": priced(1499),
      "2": priced(1499, "CAD"),
      "3": priced(1499, "USD", "2026-11-29T11:00:00Z"),
      "4": priced(1499, "USD", "2026-12-03T13:00:00Z"),
      "5": { region: "us", status: "no_price", price: null },
      "7": priced(2 ** 40),
      "8": { ...priced(1499), price: { ...priced(1499).price!, exponent: 0 } } as GdaPrice,
    });
    expect(await usSteamQuote(gda, "1", NOW)).toEqual({
      cents: 1499,
      checkedAt: "2026-12-03T11:00:00.000Z",
    });
    expect(await usSteamQuote(gda, "5", NOW)).toEqual({ cents: null, checkedAt: null });
    for (const app of ["2", "3", "4", "6", "7", "8"])
      expect(await usSteamQuote(gda, app, NOW)).toBeNull();
    expect(gda.steamPrices).toHaveBeenCalledWith("1", "us");
  });

  it("names only each game, its price, its store link and the stop link, within Discord's limit", () => {
    const one = alertMessage([{ ...fired(1), name: "Hades II" }], STOP)?.content;
    expect(one).toBe(
      `- Hades II: $19.99 on Steam <https://store.steampowered.com/app/10/?cc=us>\nStop price alerts: <${STOP}>`,
    );
    const long = { ...fired(1), name: "N".repeat(200), steamAppId: "9".repeat(19) };
    const many = alertMessage(Array(30).fill(long), STOP);
    expect(many?.content.length).toBeLessThanOrEqual(2000);
    expect(many?.content.endsWith(`Stop price alerts: <${STOP}>`)).toBe(true);
    expect(many?.shown.length).toBeGreaterThan(0);
    expect(many?.shown.length).toBeLessThan(30);
    expect(alertMessage([], STOP)).toBeNull();
    const forged = alertMessage([{ ...fired(1), name: "A\n[x](https://evil.example) *b*" }], STOP);
    expect(forged?.content).toContain(
      "- A \\[x\\]\\(https:\u200b//evil.example\\) \\*b\\*: $19.99",
    );
    const linked = alertMessage(
      [{ ...fired(1), name: `${"x".repeat(79)}😀 https://evil.example` }],
      STOP,
    );
    expect(linked?.content).toContain(`- ${"x".repeat(79)}😀: $19.99`);
    const bare = alertMessage([{ ...fired(1), name: "see https://evil.example" }], STOP)?.content;
    expect(bare).toContain("see https:\u200b//evil.example:");
    const flipped = alertMessage([{ ...fired(1), name: "Evil \u202eGame\u2066" }], STOP)?.content;
    expect(flipped).toContain("- Evil Game: $19.99");
    expect(alertMessage([long], `https://${"x".repeat(1900)}.example.com`)).toBeNull();
    // Exactly at Discord's limit the game is named; one character over, it waits.
    const one1 = [fired(1)];
    const over = (n: number) => `${STOP}${"a".repeat(n)}`;
    const room = 2000 - alertMessage(one1, STOP)!.content.length;
    expect(alertMessage(one1, over(room))?.content).toHaveLength(2000);
    expect(alertMessage(one1, over(room))?.shown).toEqual(one1);
    expect(alertMessage(one1, over(room + 1))).toBeNull();
    const two = [fired(1), fired(2)];
    const fits = 2000 - alertMessage(two, STOP)!.content.length;
    expect(alertMessage(two, over(fits))?.shown).toEqual(two);
    expect(alertMessage(two, over(fits + 1))?.shown).toEqual([fired(1)]);
  });
});

describe("a transaction that is lost around the message", () => {
  const lost = () => Promise.reject(new Error("connection lost"));
  /** Loses the transaction once the message is out, and then `tries` more statements. */
  const deliver = async (tries: number, send: () => Promise<delivery.Fired[] | null>) => {
    vi.useFakeTimers();
    const rows = [[{ got: true }], [{ ...fired(1), setAt: "2026-12-03T11:00:00Z" }]];
    const execute = vi.fn(async () => (tries-- > 0 ? lost() : [{ igdb_id: 1 }]));
    const db = {
      execute,
      transaction: async (work: (tx: object) => Promise<unknown>) => {
        await work({ execute: async () => rows.shift() ?? lost() });
      },
    } as unknown as Parameters<typeof delivery.alertDeliveryStore>[0];
    const checkedAt = new Date(NOW).toISOString();
    const quote = { igdbId: 1, steamAppId: "10", cents: 1999, checkedAt };
    const result = delivery
      .alertDeliveryStore(db)
      .deliver("1", [quote], send)
      .catch((error: Error) => error.message);
    await vi.runAllTimersAsync();
    vi.useRealTimers();
    return { result: await result, tries: execute.mock.calls.length };
  };

  it("records the message as soon as the database is back", async () => {
    expect(await deliver(2, async () => [fired(1)])).toEqual({ result: 1, tries: 3 });
  });

  it("gives up after a few tries, so a later run may send it again", async () => {
    const failed = { result: "Price alert store query failed", tries: 4 };
    expect(await deliver(9, async () => [fired(1)])).toEqual(failed);
  });

  it("records nothing when no message went out", async () => {
    const failed = { result: "Price alert store query failed", tries: 0 };
    expect(await deliver(0, lost)).toEqual(failed);
  });
});
