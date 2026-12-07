import { afterEach, describe, expect, it, vi } from "vitest";
import { hmacSha256Hex } from "../src/bot/signer";
import type * as delivery from "../src/games/alert-delivery";
import { sendAlertEmail, sendAlertEmailConfirmation } from "../src/games/alert-email-mail";
import * as send from "../src/games/alert-send";
import type { GdaClient, GdaPrice } from "../src/games/gda";

const { alertDeliveryDue, deliverPriceAlerts, discordDm } = send;
const NOW = Date.parse("2026-12-03T12:00:00Z");
const stopUrl = async (member: string) => `https://togetherweown.com/alerts/stop?t=${member}`;
const on = "true";
const env = {
  ACCOUNT_GAME_LISTS_ENABLED: on,
  ACCOUNT_PRICE_ALERTS_ENABLED: on,
  IGDB_GAMES_ENABLED: on,
  STEAM_LINKING_ENABLED: on,
  DISCORD_BOT_TOKEN: "bot",
  DISCORD_GUILD_ID: "7",
  ALERT_STOP_SECRET: "s".repeat(32),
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
  steamPricesBatch: vi.fn(),
  steamUsHistory: vi.fn(),
  subscriptionGameIds: vi.fn(),
});
const game = (id: number) => ({
  igdbId: id,
  slug: `g${id}`,
  name: `Game ${id}`,
  steamAppId: `${id}0`,
});
const fired = (id: number): delivery.Fired => ({ ...game(id), priceCents: 1999 });
type Send = Parameters<ReturnType<typeof delivery.alertDeliveryStore>["deliver"]>[2];
/** A store whose members each have alerts on the given games; records what was cleared. */
const storeWith = (
  alerts: Record<string, number[]>,
  recipient?: { id: string; address: string },
) => {
  const cleared: string[] = [];
  return {
    cleared,
    dueGames: vi.fn(async () => [1, 2, 3].map(game)),
    dueMembers: vi.fn(async (_q: delivery.Quote[], _limit: number) => Object.keys(alerts)),
    deliver: vi.fn(async (member: string, _q: delivery.Quote[], sendTo: Send) => {
      const list = (alerts[member] ?? []).map(fired);
      const used = await sendTo(list, async () => list, recipient);
      for (const f of used ?? []) cleared.push(`${member}:${f.igdbId}`);
      return used ? used.length : null;
    }),
  };
};

afterEach(() => vi.restoreAllMocks());

it.each([
  [202, true],
  [429, false],
  [502, true],
] as const)(
  "submits mail through quota admission and leaves confirmation pending on relay %i: %s",
  async (status, accepted) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status }));
    const mailer = { fetch } as unknown as Fetcher;
    const app = "https://togetherweown.com";
    const secret = env.ALERT_STOP_SECRET;
    const pending = { id: crypto.randomUUID(), expiresAt: new Date(NOW + 60_000) };
    expect(
      await sendAlertEmailConfirmation(
        mailer,
        app,
        secret,
        "42",
        "Mem.ber+test@googlemail.com",
        pending,
      ),
    ).toBe(accepted);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://price-alert-mailer/confirm");
    expect(init?.redirect).toBe("manual");
    const payload = JSON.parse(String(init?.body));
    expect(payload.to).toBe("Mem.ber+test@googlemail.com");
    expect(payload.text).toContain(`${app}/alerts/stop?confirm=${pending.id}.`);
    expect(payload.text).toContain(`${app}/alerts/stop?unsubscribe=${pending.id}.0.`);
    expect(payload.text).toContain("TWO Gaming LLC, 709 Stewart St, Killeen, TX 76541, USA");
    expect(payload.confirmation).toEqual({
      memberKey: await hmacSha256Hex(secret, "price-alert-confirm-member:42"),
      recipientKey: await hmacSha256Hex(secret, "price-alert-confirm-recipient:member@gmail.com"),
      registrationId: pending.id,
    });
  },
);

describe("price alert delivery", () => {
  it.each([
    [202, "sent", 2, ["a:1", "b:1"]],
    [302, "unknown", 1, ["a:1"]],
    [400, "retry", 1, []],
    [422, "skip", 2, []],
    [429, "retry", 1, []],
    [503, "unknown", 1, ["a:1"]],
    [null, "unknown", 1, ["a:1"]],
  ] as const)(
    "handles scheduled relay status %s as %s without logging recipient details",
    async (status, outcome, members, cleared) => {
      const recipient = { id: "registration", address: "member@example.test" };
      const store = storeWith({ a: [1], b: [1] }, recipient);
      const fetch = vi.fn(async () => {
        if (status === null) throw new Error(recipient.address);
        return new Response(null, { status });
      });
      const log = vi.spyOn(console, "info").mockImplementation(() => {});
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      const unsubscribe = "https://togetherweown.com/alerts/stop?unsubscribe=fixture";
      const tally = await deliverPriceAlerts({
        store,
        gda: gdaWith({ "10": priced(1999) }),
        now: NOW,
        clock: () => NOW,
        email: ({ address }, body) =>
          sendAlertEmail({ fetch } as unknown as Fetcher, address, body, unsubscribe),
      });
      expect(tally).toMatchObject({ members, fired: cleared.length, [outcome]: members });
      expect(store.cleared).toEqual(cleared);
      expect(fetch).toHaveBeenCalledTimes(members);
      const diagnostics = JSON.stringify([...log.mock.calls, ...errors.mock.calls]);
      expect(diagnostics).toContain('"channel":"email"');
      expect(diagnostics).not.toContain(recipient.address);
      expect(diagnostics).not.toContain(unsubscribe);
    },
  );

  it.each(["recipient withdrawn", "matches cleared"])("skips email when %s", async (reason) => {
    const recipient = { id: "registration", address: "member@example.test" };
    const store = storeWith({ a: [1] }, reason === "recipient withdrawn" ? undefined : recipient);
    if (reason === "matches cleared")
      store.deliver.mockImplementationOnce(async (_m, _q, sendTo) => {
        await sendTo([fired(1)], async () => [], recipient);
        return null;
      });
    const email = vi.fn(async () => "sent" as const);
    await deliverPriceAlerts({
      store,
      gda: gdaWith({ "10": priced(1999) }),
      now: NOW,
      clock: () => NOW,
      email,
    });
    expect(store.deliver).toHaveBeenCalledOnce();
    expect(email).not.toHaveBeenCalled();
    expect(store.cleared).toEqual([]);
  });

  it("skips the email store query when the shared budget is exhausted", async () => {
    const store = storeWith({});
    await deliverPriceAlerts({
      store,
      gda: gdaWith({}),
      now: NOW,
      clock: () => NOW + send.ALERT_RUN_BUDGET_MS + 1,
      email: async () => "sent",
    });
    expect(store.dueGames).not.toHaveBeenCalled();
  });

  it("runs only with the alert flag, a bot token and on the first cron of the hour", () => {
    expect(alertDeliveryDue(env, NOW)).toBe(true);
    expect(alertDeliveryDue(env, NOW + 600_000)).toBe(false);
    expect(alertDeliveryDue({ ...env, ACCOUNT_PRICE_ALERTS_ENABLED: undefined }, NOW)).toBe(false);
    expect(alertDeliveryDue({ ...env, ACCOUNT_GAME_LISTS_ENABLED: "1" }, NOW)).toBe(false);
    expect(alertDeliveryDue({ ...env, DISCORD_BOT_TOKEN: " " }, NOW)).toBe(false);
    expect(alertDeliveryDue({ ...env, DISCORD_GUILD_ID: "" }, NOW)).toBe(false);
    // No stop link, no DM.
    expect(alertDeliveryDue({ ...env, ALERT_STOP_SECRET: "s".repeat(31) }, NOW)).toBe(false);
  });

  it("opens the channel, then checks guild membership right before sending without mentions", async () => {
    const calls: [string, RequestInit][] = [];
    // The member lookup answers `pre`, the message `status`, both with `code`.
    const discord = (status: number, code?: number, pre = 200, open = 200) =>
      (async (url: string, init: RequestInit) => {
        calls.push([url, init]);
        const at = url.endsWith("/messages") ? status : url.includes("/guilds/") ? pre : open;
        return new Response(JSON.stringify({ id: "123", code }), { status: at });
      }) as unknown as typeof fetch;
    const dm = async (transport: typeof fetch, member = "42", text: string | null = "hi") => {
      const send = await discordDm("tok", "7", transport)(member);
      return typeof send === "string" ? send : send(async () => text);
    };
    expect(await dm(discord(200))).toBe("sent");
    expect(
      calls.map(([url, init]) => [url, init.method, init.body && JSON.parse(String(init.body))]),
    ).toEqual([
      ["https://discord.com/api/v10/users/@me/channels", "POST", { recipient_id: "42" }],
      ["https://discord.com/api/v10/guilds/7/members/42", "GET", undefined],
      [
        "https://discord.com/api/v10/channels/123/messages",
        "POST",
        { content: "hi", allowed_mentions: { parse: [] }, flags: 4 },
      ],
    ]);
    const headers = new Headers(calls[0]?.[1].headers);
    expect(headers.get("authorization")).toBe("Bot tok");
    expect(headers.get("user-agent")).toMatch(/^DiscordBot \(/);
    expect(calls.map(([, init]) => init.redirect)).toEqual(["manual", "manual", "manual"]);
    // Prepared without a send: only the channel is opened.
    calls.length = 0;
    expect(typeof (await discordDm("tok", "7", discord(200))("42"))).toBe("function");
    expect(calls.map(([url]) => url)).toEqual(["https://discord.com/api/v10/users/@me/channels"]);
    expect(await dm(discord(403, 50007))).toBe("refused");
    // No mutual guild keeps the alert and lets the run go on; any other failure stops it.
    expect(await dm(discord(400, 50278))).toBe("skip");
    expect(await dm(discord(404, 10013))).toBe("skip"); // Unknown User
    expect(await dm(discord(200, 50007, 200, 400))).toBe("skip"); // refused at channel open
    // Nothing still set after the membership check: no message is posted.
    expect(await dm(discord(200), "42", null)).toBe("skip");
    for (const status of [307, 400, 401, 403, 429]) expect(await dm(discord(status))).toBe("retry");
    // A 5xx on the message may have been delivered: the alert is used and the run stops.
    expect(await dm(discord(502))).toBe("unknown");
    // Only Discord's Unknown Member proves the member left; other lookup failures stop the run.
    expect(await dm(discord(200, 10007, 404))).toBe("skip");
    for (const pre of [404, 403, 429, 500])
      expect(await dm(discord(200, undefined, pre))).toBe("retry");
    calls.length = 0;
    expect(await dm(discord(200), "1/../x")).toBe("skip");
    expect(calls).toEqual([]);
    // A rate limit whose body never finishes is still a rate limit.
    const stalled = (async (url: string) =>
      url.endsWith("/messages")
        ? new Response(new ReadableStream(), { status: 429 })
        : new Response(JSON.stringify({ id: "1" }))) as unknown as typeof fetch;
    expect(await dm(stalled)).toBe("retry");
    const down = (async () => Promise.reject(new TypeError("network"))) as unknown as typeof fetch;
    expect(await dm(down)).toBe("retry");
    const lost = (async (url: string) =>
      url.endsWith("/messages")
        ? Promise.reject(new Error("timeout"))
        : new Response(JSON.stringify({ id: "1" }))) as unknown as typeof fetch;
    expect(await dm(lost)).toBe("unknown");
  });

  it("sends one DM per member, clears only what it sent and stops at the first retry", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = storeWith({ a: [1, 2], b: [1], e: [2], c: [3], d: [1] });
    const gda = gdaWith({ "10": priced(1500), "20": priced(900) });
    const outcomes: Record<string, send.DmOutcome> = {
      a: "sent",
      b: "refused",
      c: "retry",
    };
    const posted: string[] = [];
    // e is no longer in the guild: it is skipped before any row is locked.
    const dm = vi.fn(async (member: string) =>
      member === "e"
        ? ("skip" as const)
        : async (content: () => Promise<string | null>) => {
            posted.push((await content()) ?? "");
            return outcomes[member] ?? "sent";
          },
    );
    const clock = () => NOW;
    const tally = await deliverPriceAlerts({ store, gda, dm, stopUrl, now: NOW, clock });
    expect(store.dueGames).toHaveBeenCalledWith(send.ALERT_GAMES_PER_RUN);
    const quotes = [
      { igdbId: 1, steamAppId: "10", cents: 1500 },
      { igdbId: 2, steamAppId: "20", cents: 900 },
    ];
    expect(store.dueMembers).toHaveBeenCalledWith(quotes, send.ALERT_MEMBERS_PER_RUN);
    expect(dm.mock.calls.map(([member]) => member)).toEqual(["a", "b", "e", "c"]);
    expect(posted[0]).toMatch(/Game 1: .*\n- Game 2: .*\nStop price alerts: <.*\?t=a>$/);
    expect(store.deliver.mock.calls.map(([member]) => member)).toEqual(["a", "b", "c"]);
    expect(store.cleared).toEqual(["a:1", "a:2", "b:1"]);
    const counts = { members: 4, fired: 3, sent: 1, refused: 1, skip: 1, retry: 1 };
    expect(tally).toMatchObject(counts);
    expect(error).toHaveBeenCalledWith(
      "Price alert run interrupted",
      expect.objectContaining({ event: "price_alerts", ...counts }),
    );
    const logged = JSON.stringify(error.mock.calls);
    for (const secret of ['"a"', "Game", "1500"]) expect(logged).not.toContain(secret);
    store.dueGames.mockRejectedValueOnce(new Error("db down"));
    expect((await deliverPriceAlerts({ store, gda, dm, stopUrl, now: NOW, clock })).failed).toBe(1);
    // A send whose alert changed meanwhile clears nothing but still counts as sent.
    const changed = storeWith({ a: [1] });
    changed.deliver.mockImplementationOnce(async (_m, _q, sendTo) => {
      await sendTo([fired(1)], async () => [fired(1)]);
      return 0;
    });
    const changedRun = { store: changed, gda, dm, stopUrl, now: NOW, clock };
    expect(await deliverPriceAlerts(changedRun)).toMatchObject({ sent: 1, fired: 0 });
    // A possibly delivered 5xx uses the alert and stops the run.
    const lost = storeWith({ a: [1], b: [1] });
    const unsure = vi.fn(
      async () => async (c: () => Promise<unknown>) => (await c(), "unknown" as const),
    );
    const lostRun = { store: lost, gda, dm: unsure, stopUrl, now: NOW, clock };
    expect(await deliverPriceAlerts(lostRun)).toMatchObject({ members: 1, unknown: 1, fired: 1 });
    // Near the end of the budget, no new member starts; the rest wait for the next run.
    const late = storeWith({ a: [1], b: [1] });
    let t = NOW;
    const slow = vi.fn(async () => async () => {
      t = NOW + send.ALERT_RUN_BUDGET_MS - 10_000;
      return "sent" as const;
    });
    const run = { store: late, gda, dm: slow, stopUrl, now: NOW, clock: () => t };
    expect((await deliverPriceAlerts(run)).members).toBe(1);
  });

  it("routes Discord step timing and failures to Workers Logs with a fixed set of fields", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const privateText = "member@example.test 123456789012345678";
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ id: "987654321098765432", privateText }))
      .mockResolvedValueOnce(Response.json({ privateText }))
      .mockRejectedValueOnce(new Error(privateText))
      .mockResolvedValueOnce(Response.json({ privateText }, { status: 429 }));
    const dm = discordDm("bot", "7", transport);
    const send = await dm("123456789012345678");
    if (typeof send === "string") throw new Error("expected an open channel");
    expect(await send(async () => privateText)).toBe("unknown");
    expect(await dm("123456789012345678")).toBe("retry");
    const entry = (step: string, status: number | null) => ({
      event: "price_alert_discord",
      step,
      status,
      duration_ms: expect.any(Number),
      build_sha: null,
      release: null,
    });
    expect(info.mock.calls).toEqual([
      [entry("open_channel", 200)],
      [entry("check_membership", 200)],
    ]);
    expect(error.mock.calls).toEqual([
      ["Price alert Discord request failed", entry("send_message", null)],
    ]);
    expect(warn.mock.calls).toEqual([[entry("open_channel", 429)]]);
  });

  it("sends nothing, keeps the alert and stops the run when a stop link cannot be made", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const store = storeWith({ a: [1], b: [1] });
    const gda = gdaWith({ "10": priced(1500) });
    const post = vi.fn(async () => "sent" as const);
    const dm = vi.fn(async () => post);
    const sealed = vi.fn(async (member: string) =>
      member === "a" ? Promise.reject(new Error("seal failed")) : stopUrl(member),
    );
    const run = { store, gda, dm, stopUrl: sealed, now: NOW, clock: () => NOW };
    expect(await deliverPriceAlerts(run)).toMatchObject({ members: 1, failed: 1, fired: 0 });
    expect(sealed).toHaveBeenCalledTimes(1);
    expect(store.deliver).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    expect(store.cleared).toEqual([]);
  });
});
