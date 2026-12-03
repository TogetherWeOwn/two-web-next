import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobsEnv } from "../src/env";
import { alertDeliveryStore } from "../src/games/alert-delivery";
import { alertStopKey, openAlertStop } from "../src/games/alert-stop";
import { PRUNE_CRON, RECONCILE_CRON } from "../src/jobs/constants";
import { handleScheduled } from "../src/jobs/worker";
import { syncSteamDaily } from "../src/steam/sync";

// Wiring only: no pool connects, and the alert store reports no due games, so
// a pass that starts never reaches GDA or Discord, except in the one test that
// stubs both to follow a DM's stop link.
vi.mock("postgres", () => ({
  default: vi.fn(() =>
    Object.assign(
      vi.fn(async () => []),
      { end: vi.fn(async () => {}) },
    ),
  ),
}));
vi.mock("drizzle-orm/postgres-js", () => ({ drizzle: vi.fn(() => ({})) }));
vi.mock(import("../src/db/connection"), async (original) => ({
  ...(await original()),
  installPerRequestStatementBound: <T>(client: T) => client,
}));
vi.mock("../src/jobs/cron", () => ({
  runScheduled: vi.fn(async () => {}),
  reconcileEvents: vi.fn(),
  pruneModelTables: vi.fn(),
}));
vi.mock("../src/alerts", () => ({ alertScheduledFailing: vi.fn() }));
vi.mock("../src/steam/store", () => ({ steamStore: vi.fn(() => ({})) }));
vi.mock(import("../src/steam/sync"), async (original) => ({
  ...(await original()),
  syncSteamDaily: vi.fn(async () => {}),
}));
vi.mock(import("../src/games/alert-delivery"), async (original) => ({
  ...(await original()),
  alertDeliveryStore: vi.fn(),
}));

const dueGames = vi.fn(async () => []);
const on = "true";
const env = (extra: Record<string, string> = {}) =>
  ({
    DATABASE_URL: "postgres://wiring.invalid/db",
    APP_URL: "https://togetherweown.com",
    ACCOUNT_GAME_LISTS_ENABLED: on,
    ACCOUNT_PRICE_ALERTS_ENABLED: on,
    IGDB_GAMES_ENABLED: on,
    STEAM_LINKING_ENABLED: on,
    DISCORD_BOT_TOKEN: "bot",
    DISCORD_GUILD_ID: "7",
    ALERT_STOP_SECRET: "s".repeat(32),
    GDA_ENABLED: on,
    GDA_API_URL: "https://gda.invalid/",
    GDA_API_KEY: "gda",
    ...extra,
  }) as unknown as JobsEnv;
// The first cron of a UTC hour: the only one that runs delivery.
const HOUR = Date.parse("2026-12-03T12:00:00Z");
const run = (cron: string, e: JobsEnv, scheduledTime = HOUR) =>
  handleScheduled({ cron, scheduledTime } as ScheduledController, e);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(syncSteamDaily).mockReset().mockResolvedValue(undefined);
  vi.mocked(alertDeliveryStore).mockReturnValue({
    dueGames,
    dueMembers: vi.fn(),
    deliver: vi.fn(),
  } as unknown as ReturnType<typeof alertDeliveryStore>);
  vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("price alert pass in the scheduled handler", () => {
  it("runs once on the reconcile cron with GDA configured", async () => {
    await run(RECONCILE_CRON, env());
    expect(dueGames).toHaveBeenCalledTimes(1);
  });

  it("never runs on the daily prune cron", async () => {
    await run(PRUNE_CRON, env());
    expect(dueGames).not.toHaveBeenCalled();
  });

  it("skips the other reconcile crons of the hour", async () => {
    await run(RECONCILE_CRON, env(), HOUR + 10 * 60_000);
    expect(alertDeliveryStore).not.toHaveBeenCalled();
  });

  for (const [name, extra] of [
    ["GDA off", { GDA_ENABLED: "false" }],
    ["no GDA key", { GDA_API_KEY: "" }],
    ["an http GDA URL", { GDA_API_URL: "http://gda.invalid/" }],
  ] as const) {
    it(`stays off on the reconcile cron with ${name}`, async () => {
      await run(RECONCILE_CRON, env(extra));
      expect(alertDeliveryStore).not.toHaveBeenCalled();
    });
  }

  it("runs after a failed Steam sync, and the invocation still fails", async () => {
    let failSync: ((err: Error) => void) | undefined;
    vi.mocked(syncSteamDaily).mockImplementationOnce(
      () => new Promise((_, reject) => (failSync = reject)),
    );
    // Settled either way at once, so an early exit cannot leave a stray rejection.
    const outcome = run(RECONCILE_CRON, env({ STEAM_WEB_API_KEY: "steam" })).then(
      () => null,
      (err: Error) => err.message,
    );
    try {
      await vi.waitFor(() => expect(syncSteamDaily).toHaveBeenCalledTimes(1));
      // Delivery waits for the sync to settle.
      expect(alertDeliveryStore).not.toHaveBeenCalled();
    } finally {
      failSync?.(new Error("steam down"));
    }
    expect(await outcome).toBe("Scheduled Steam sync failed");
    expect(dueGames).toHaveBeenCalledTimes(1);
  });

  it("DMs a stop link that opens only to its recipient and never names them", async () => {
    const member = "123456789012345678";
    const game = { igdbId: 1, slug: "g", name: "Game", steamAppId: "440" };
    const fired = [{ ...game, priceCents: 999 }];
    vi.mocked(alertDeliveryStore).mockReturnValue({
      dueGames: vi.fn(async () => [game]),
      dueMembers: vi.fn(async () => [member]),
      deliver: vi.fn(
        async (_m, _q, send) => (await send(fired, async () => fired))?.length ?? null,
      ),
    } as unknown as ReturnType<typeof alertDeliveryStore>);
    const posted: string[] = [];
    const checkedAt = new Date(Date.now() - 60_000).toISOString();
    const price = { currency: "USD", exponent: 2, initialMinor: 1999, finalMinor: 999 };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith("https://gda.invalid/"))
          return Response.json({
            store: "steam",
            productId: "440",
            prices: [{ region: "us", status: "priced", checkedAt, price }],
          });
        if (url.endsWith("/users/@me/channels")) return Response.json({ id: "123" });
        if (url.includes("/guilds/")) return Response.json({});
        posted.push(JSON.parse(String(init?.body)).content);
        return Response.json({ id: "9" });
      }),
    );
    try {
      await run(RECONCILE_CRON, env());
    } finally {
      vi.unstubAllGlobals();
    }
    expect(posted).toHaveLength(1);
    expect(posted[0]).not.toContain(member);
    const token = posted[0]?.match(/\/alerts\/stop\?t=([A-Za-z0-9_-]+)>$/)?.[1] ?? "";
    expect(await openAlertStop((await alertStopKey("s".repeat(32)))!, token)).toBe(member);
    expect(await openAlertStop((await alertStopKey("t".repeat(32)))!, token)).toBeNull();
  });
});
