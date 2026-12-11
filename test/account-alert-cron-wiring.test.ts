import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobsEnv } from "../src/env";
import { alertDeliveryStore } from "../src/games/alert-delivery";
import { openAlertEmailToken } from "../src/games/alert-email";
import { alertStopKey, openAlertStop } from "../src/games/alert-stop";
import { PRUNE_CRON, RECONCILE_CRON } from "../src/jobs/constants";
import { handleScheduled } from "../src/jobs/worker";
import { syncSteamDaily } from "../src/steam/sync";

// Wiring only: no pool connects, and the alert store reports no due games, so
// a pass that starts only reaches GDA or a delivery transport in the send tests.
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

  it("runs both channel passes when both transports are configured", async () => {
    await run(RECONCILE_CRON, {
      ...env({ ACCOUNT_GAME_RETENTION_ENABLED: on }),
      PRICE_ALERT_MAILER: { fetch: vi.fn() } as unknown as Fetcher,
    });
    expect(alertDeliveryStore).toHaveBeenNthCalledWith(1, expect.anything());
    expect(alertDeliveryStore).toHaveBeenNthCalledWith(2, expect.anything(), "email");
    expect(dueGames).toHaveBeenCalledTimes(2);
  });

  it("never runs on the daily prune cron", async () => {
    await run(PRUNE_CRON, env());
    expect(dueGames).not.toHaveBeenCalled();
  });

  it("skips the other reconcile crons of the hour", async () => {
    await run(RECONCILE_CRON, env(), HOUR + 10 * 60_000);
    expect(alertDeliveryStore).not.toHaveBeenCalled();
  });

  it("keeps email dormant without the flags, retention, relay, GDA or an hourly tick", async () => {
    const fetch = vi.fn();
    const enabled = {
      ...env({ DISCORD_BOT_TOKEN: "", ACCOUNT_GAME_RETENTION_ENABLED: on }),
      PRICE_ALERT_MAILER: { fetch } as unknown as Fetcher,
    };
    for (const disabled of [
      { ACCOUNT_GAME_LISTS_ENABLED: "false" },
      { ACCOUNT_PRICE_ALERTS_ENABLED: "false" },
      { ACCOUNT_GAME_RETENTION_ENABLED: "false" },
      { PRICE_ALERT_MAILER: undefined },
      { GDA_API_KEY: "" },
      { ALERT_STOP_SECRET: "" },
    ]) {
      await run(RECONCILE_CRON, { ...enabled, ...disabled });
    }
    await run(RECONCILE_CRON, enabled, HOUR + 10 * 60_000);
    await run(PRUNE_CRON, enabled);
    expect(alertDeliveryStore).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends a scheduled email with live matches and a signed unsubscribe link without a bot", async () => {
    const game = { igdbId: 1, slug: "g", name: "Game (VR)", steamAppId: "440" };
    const member = "123456789012345678";
    const recipient = { id: crypto.randomUUID(), address: "member@example.test" };
    const fired = { ...game, priceCents: 999 };
    const stale = { ...fired, igdbId: 2, name: "Cleared Game" };
    const cleared = vi.fn();
    const deliver = vi.fn<ReturnType<typeof alertDeliveryStore>["deliver"]>(
      async (_m, _q, send) => {
        cleared(await send([fired, stale], async () => [fired], recipient));
        return 1;
      },
    );
    vi.mocked(alertDeliveryStore).mockReturnValue({
      dueGames: vi.fn(async () => [game]),
      dueMembers: vi.fn(async () => [member]),
      deliver,
    });
    const gdaFetch = vi.fn(async () =>
      Response.json({
        store: "steam",
        productId: "440",
        prices: [
          {
            region: "us",
            status: "priced",
            checkedAt: new Date(Date.now() - 60_000).toISOString(),
            price: { currency: "USD", exponent: 2, initialMinor: 1999, finalMinor: 999 },
          },
        ],
      }),
    );
    const mailFetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response(null, { status: 202 }),
    );
    vi.stubGlobal("fetch", gdaFetch);
    const enabled = {
      ...env({
        APP_URL: "https://next.togetherweown.com",
        DISCORD_BOT_TOKEN: "",
        ACCOUNT_GAME_RETENTION_ENABLED: on,
      }),
      PRICE_ALERT_MAILER: { fetch: mailFetch } as unknown as Fetcher,
    };
    try {
      await run(RECONCILE_CRON, enabled);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(gdaFetch).toHaveBeenCalledExactlyOnceWith(
      "https://gda.invalid/v1/prices/steam/440?region=us",
      expect.any(Object),
    );
    expect(alertDeliveryStore).toHaveBeenCalledExactlyOnceWith(expect.anything(), "email");
    expect(deliver).toHaveBeenCalledOnce();
    expect(cleared).toHaveBeenCalledExactlyOnceWith([fired]);
    expect(mailFetch).toHaveBeenCalledOnce();
    const [url, options] = mailFetch.mock.calls[0]!;
    expect(url).toBe("https://price-alert-mailer/send");
    expect(options).toMatchObject({ method: "POST", redirect: "manual" });
    const message = JSON.parse(String(options?.body));
    expect(message).toEqual({
      to: recipient.address,
      subject: "Together We Own price alerts",
      text: expect.stringContaining(
        "Game (VR): $9.99 on Steam\nhttps://store.steampowered.com/app/440/",
      ),
    });
    expect(message.text).toContain("TWO Gaming LLC, 709 Stewart St, Killeen, TX 76541, USA");
    expect(message.text).not.toContain("Cleared Game");
    expect(message.text).not.toContain(member);
    const unsubscribe = new URL(
      message.text.match(/^Unsubscribe from email price alerts: (.+)$/m)?.[1] ?? "",
    );
    expect(`${unsubscribe.origin}${unsubscribe.pathname}`).toBe(
      "https://next.togetherweown.com/alerts/stop",
    );
    const token = unsubscribe.searchParams.get("unsubscribe") ?? "";
    expect(await openAlertEmailToken("s".repeat(32), "unsubscribe", token)).toBe(recipient.id);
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
    const calls: [string, string, unknown][] = [];
    const checkedAt = new Date(Date.now() - 60_000).toISOString();
    const price = { currency: "USD", exponent: 2, initialMinor: 1999, finalMinor: 999 };
    const discord = "https://discord.com/api/v10";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push([init?.method ?? "GET", url, body]);
        if (url === "https://gda.invalid/v1/prices/steam/440?region=us")
          return Response.json({
            store: "steam",
            productId: "440",
            prices: [{ region: "us", status: "priced", checkedAt, price }],
          });
        if (url === `${discord}/users/@me/channels`) return Response.json({ id: "123" });
        if (url === `${discord}/guilds/7/members/${member}`) return Response.json({});
        if (url === `${discord}/channels/123/messages`) return Response.json({ id: "9" });
        return new Response(null, { status: 599 });
      }),
    );
    try {
      await run(RECONCILE_CRON, env({ APP_URL: "https://next.togetherweown.com" }));
    } finally {
      vi.unstubAllGlobals();
    }
    expect(calls.map(([method, url]) => `${method} ${url}`)).toEqual([
      "GET https://gda.invalid/v1/prices/steam/440?region=us",
      `POST ${discord}/users/@me/channels`,
      `GET ${discord}/guilds/7/members/${member}`,
      `POST ${discord}/channels/123/messages`,
    ]);
    expect(calls[1]?.[2]).toEqual({ recipient_id: member });
    const content = (calls[3]?.[2] as { content: string }).content;
    expect(content).not.toContain(member);
    const stop = new URL(content.match(/^Stop price alerts: <(.+)>$/m)?.[1] ?? "");
    expect(`${stop.origin}${stop.pathname}`).toBe("https://next.togetherweown.com/alerts/stop");
    const token = stop.searchParams.get("t") ?? "";
    // The posted token names its recipient, and only under the configured secret.
    expect(await openAlertStop((await alertStopKey("s".repeat(32)))!, token)).toBe(member);
    expect(await openAlertStop((await alertStopKey("t".repeat(32)))!, token)).toBeNull();
  });
});
