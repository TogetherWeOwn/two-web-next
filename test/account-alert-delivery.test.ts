import { describe, expect, it, vi } from "vitest";
import * as delivery from "../src/games/alert-delivery";
import type { GdaClient, GdaPrice } from "../src/games/gda";

const { alertMessage, usSteamCents } = delivery;
const NOW = Date.parse("2026-12-03T12:00:00Z");
const APP = "https://togetherweown.com";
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
  steamPricesBatch: vi.fn(),
});
const game = (id: number) => ({
  igdbId: id,
  slug: `g${id}`,
  name: `Game ${id}`,
  steamAppId: `${id}0`,
});
const fired = (id: number): delivery.Fired => ({ ...game(id), belowCents: 2000, priceCents: 1999 });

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
    expect(await usSteamCents(gda, "1", NOW)).toBe(1499);
    for (const app of ["2", "3", "4", "5", "6", "7", "8"])
      expect(await usSteamCents(gda, app, NOW)).toBeNull();
    expect(gda.steamPrices).toHaveBeenCalledWith("1", "us");
  });

  it("names only the games that fit a DM under Discord's limit, whatever the site URL", () => {
    const one = alertMessage([{ ...fired(1), name: "Hades II" }], APP)?.content;
    expect(one).toContain(`- Hades II is $19.99 on Steam (your alert: $20.00) ${APP}/games/g1`);
    expect(one).toContain(
      `sends once. Set a new one or manage alerts on your profile: ${APP}/profile#account-games`,
    );
    const long = { ...fired(1), name: "N".repeat(200), slug: "s".repeat(55) };
    const many = alertMessage(Array(20).fill(long), `https://${"x".repeat(50)}.example.com/a?b`);
    expect(many?.content.length).toBeLessThanOrEqual(2000);
    expect(many?.content).not.toContain("/a?b");
    expect(many?.shown.length).toBeGreaterThan(0);
    expect(many?.shown.length).toBeLessThan(20);
    expect(alertMessage([], APP)).toBeNull();
    const forged = alertMessage([{ ...fired(1), name: "A\n[x](https://evil.example) *b*" }], APP);
    expect(forged?.content).toContain(
      "- A \\[x\\]\\(https:\u200b//evil.example\\) \\*b\\* is $19.99",
    );
    const linked = alertMessage(
      [{ ...fired(1), name: `${"x".repeat(79)}😀 https://evil.example` }],
      APP,
    );
    expect(linked?.content).toContain(`- ${"x".repeat(79)}😀 is $19.99`);
    const bare = alertMessage([{ ...fired(1), name: "see https://evil.example" }], APP)?.content;
    expect(bare).toContain("see https:\u200b//evil.example is");
    const flipped = alertMessage([{ ...fired(1), name: "Evil \u202eGame\u2066" }], APP)?.content;
    expect(flipped).toContain("- Evil Game is $19.99");
    expect(alertMessage([long], `https://${"x".repeat(1800)}.example.com`)).toBeNull();
  });
});
