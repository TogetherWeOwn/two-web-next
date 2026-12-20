import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { handleAccountGameList } from "../src/games/account-list-route";
import {
  type AccountGameLists,
  alertTracked,
  isPriceAlert,
  type PriceAlert,
  withUntrackedUnpriced,
} from "../src/games/account-lists";
import type { alertDeliveryStore, Fired, Quote } from "../src/games/alert-delivery";
import {
  alertDeliveryDue,
  deliverPriceAlerts,
  discordDm,
  hourlyPriceAlerts,
} from "../src/games/alert-send";
import { type GdaClient, gdaClient } from "../src/games/gda";
import { selectedOffer } from "../src/games/offer-selection";
import recorded from "./fixtures/two/price-alert-responses.json";
import { htmlText } from "./helpers/html-text";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";

// A2's recorded Game Data API responses for the invented US Steam example, copied verbatim.
const WEB = "https://web.example.test";
const GDA = "https://gda.example.test";
const DISCORD = "https://discord.com/api/v10";
const MEMBER = "100000000000000001";
const GUILD = "7";
const NINE = "2026-12-01T09:00:00.000Z";
const NOON = "2026-12-01T12:00:00.000Z";
const flags = {
  ACCOUNT_GAME_LISTS_ENABLED: "true",
  ACCOUNT_PRICE_ALERTS_ENABLED: "true",
  IGDB_GAMES_ENABLED: "true",
  STEAM_LINKING_ENABLED: "true",
};

type Game = { igdbId: number; slug: string; name: string; steamAppId: string | null };
const KESTREL: Game = {
  igdbId: 3,
  slug: "kestrel-run",
  name: "Kestrel Run",
  steamAppId: "9900001",
};
const HARBOR: Game = {
  igdbId: 4,
  slug: "quiet-harbor",
  name: "Quiet Harbor",
  steamAppId: "9900004",
};
const UNLISTED: Game = { igdbId: 5, slug: "lantern-moor", name: "Lantern Moor", steamAppId: null };
const UNTRACKED: Game = {
  igdbId: 6,
  slug: "ember-ward",
  name: "Ember Ward",
  steamAppId: "9900002",
};
const CATALOG = [KESTREL, HARBOR, UNLISTED, UNTRACKED];

/**
 * One synthetic member's account, held to the contract of `accountGameLists` and
 * `alertDeliveryStore`, with the Kit route's Game Data API check: an alert needs a wishlist
 * entry on a game whose Steam app Game Data API tracks, fires when the quote is at or below it, and is used once it is sent.
 */
function account(gda: GdaClient | null = recordedGda(NOON).gda) {
  const saved = new Map<string, PriceAlert | null>();
  const bySlug = (slug: string) => CATALOG.find((g) => g.slug === slug);
  const lists = {
    find: async (slug: string) => bySlug(slug)?.igdbId ?? null,
    set: async (_member: string, igdbId: number, list: string) => {
      const game = CATALOG.find((g) => g.igdbId === igdbId);
      if (!game || list !== "wishlist") return false;
      if (!saved.has(game.slug)) saved.set(game.slug, null);
      return true;
    },
    remove: async (_member: string, slug: string) => void saved.delete(slug),
    setAlert: async (_member: string, slug: string, alert: PriceAlert | null) => {
      if (!saved.has(slug)) return alert === null;
      if (alert && (!isPriceAlert(alert) || !bySlug(slug)?.steamAppId)) return false;
      if (alert && !(await alertTracked(gda, bySlug(slug)?.steamAppId ?? undefined))) return false;
      saved.set(slug, alert);
      return true;
    },
  };
  const active = () => CATALOG.filter((g) => g.steamAppId && saved.get(g.slug)?.discord);
  const matched = (quotes: Quote[]): Fired[] =>
    active().flatMap((g) => {
      const quote = quotes.find((q) => q.igdbId === g.igdbId && q.steamAppId === g.steamAppId);
      const below = saved.get(g.slug)?.belowCents ?? -1;
      return quote && below >= quote.cents
        ? [
            {
              igdbId: g.igdbId,
              slug: g.slug,
              name: g.name,
              steamAppId: quote.steamAppId,
              priceCents: quote.cents,
            },
          ]
        : [];
    });
  const claimed = new Map<string, Fired[]>();
  const store: ReturnType<typeof alertDeliveryStore> = {
    dedupRetry: false,
    reconcile: async () => 0,
    dueGames: async () => active().map((g) => ({ ...g, steamAppId: g.steamAppId ?? "" })),
    dueMembers: async (quotes) => (matched(quotes).length ? [MEMBER] : []),
    claim: async (_member, quotes, fit) => {
      const list = matched(quotes);
      const chosen = fit ? fit(list) : list;
      if (chosen.length === 0) return null;
      const deliveryKey = crypto.randomUUID();
      claimed.set(deliveryKey, chosen);
      return { deliveryKey, fired: chosen, reclaimed: false };
    },
    settle: async (deliveryKey, outcome) => {
      const list = claimed.get(deliveryKey) ?? [];
      claimed.delete(deliveryKey);
      if (outcome !== "consumed") return 0;
      for (const f of list) saved.set(f.slug, null);
      return list.length;
    },
    deliver: async (_member, quotes, send) => {
      const fired = matched(quotes);
      if (fired.length === 0) return 0;
      const sent = await send(fired, async () => matched(quotes));
      if (!sent) return null;
      for (const f of sent) saved.set(f.slug, null);
      return sent.length;
    },
  };
  const view = (): AccountGameLists => {
    const wishlist = CATALOG.filter((g) => saved.has(g.slug));
    return {
      wishlist: wishlist.map(({ igdbId, slug, name }) => ({ igdbId, slug, name })),
      ignored: [],
      owned: [],
      hidden: [],
      alerts: Object.fromEntries(
        wishlist.flatMap((g) => {
          const alert = saved.get(g.slug);
          return alert ? [[g.slug, alert]] : [];
        }),
      ),
      unpriced: wishlist.filter((g) => !g.steamAppId).map((g) => g.slug),
    };
  };
  /** An alert an older Worker saved before alerts were checked with Game Data API. */
  const seed = (slug: string, alert: PriceAlert) => void saved.set(slug, alert);
  const profile = (read: GdaClient | null = gda) => {
    const apps = CATALOG.flatMap((g) =>
      g.steamAppId && saved.get(g.slug) ? [[g.slug, g.steamAppId] as const] : [],
    );
    return withUntrackedUnpriced(view(), new Map(apps), read);
  };
  const post = async (body: string, principal: string | number = MEMBER) => {
    const request = new Request(`${WEB}/account/games`, {
      method: "POST",
      body,
      headers: { origin: WEB, "content-type": "application/x-www-form-urlencoded" },
    });
    const env = { APP_URL: WEB, SESSION_SECRET: "s", ...flags };
    const response = await handleAccountGameList(request, env, {
      ...lists,
      principal: async () => principal,
    });
    return response.headers.get("location") ?? response.status;
  };
  return { post, profile, seed, store, view };
}

const recordedAt = (at: string, path: string) =>
  recorded.find((r) => r.at === at && r.path === path);

/**
 * Game Data API that answers only with A2's recorded responses for one moment. A2 recorded
 * no batch call, so a batch reply is built from the recorded reply for each app.
 */
function recordedGda(at: string) {
  const requests: string[] = [];
  const fetcher = async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const path = url.pathname + url.search;
    requests.push(path);
    if (url.origin !== GDA) throw new Error(`unrecorded request ${path}`);
    const ids =
      url.pathname === "/v1/prices/steam" ? url.searchParams.get("ids")?.split(",") : null;
    if (ids) {
      const items = ids.map((id) => {
        const hit = recordedAt(at, `/v1/prices/steam/${id}?region=us`);
        if (!hit) throw new Error(`unrecorded request ${path}`);
        return hit.status === 200
          ? hit.body
          : { store: "steam", productId: id, prices: null, error: "not_tracked" };
      });
      return Response.json({ store: "steam", region: "us", items });
    }
    const hit = recordedAt(at, path);
    if (!hit) throw new Error(`unrecorded request ${path}`);
    return Response.json(hit.body, { status: hit.status });
  };
  const gda = gdaClient({ GDA_ENABLED: "true", GDA_API_URL: GDA, GDA_API_KEY: "k" }, { fetcher });
  if (!gda) throw new Error("GDA client off");
  return { gda, requests };
}

/** Discord in this process: the posted DM is the local notification. */
function localDiscord(inGuild = true) {
  const notifications: string[] = [];
  const steps: string[] = [];
  const transport = async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).replace(DISCORD, "");
    steps.push(path);
    if (path === "/users/@me/channels") return Response.json({ id: "555" });
    if (path === `/guilds/${GUILD}/members/${MEMBER}`)
      return inGuild ? Response.json({}) : Response.json({ code: 10007 }, { status: 404 });
    if (path === "/channels/555/messages") {
      notifications.push(JSON.parse(String(init?.body)).content);
      return Response.json({ id: "1" });
    }
    throw new Error(`unexpected Discord call ${path}`);
  };
  return { dm: discordDm("bot", GUILD, transport), notifications, steps };
}

async function run(store: ReturnType<typeof alertDeliveryStore>, at: string, inGuild = true) {
  const { gda, requests } = recordedGda(at);
  const discord = localDiscord(inGuild);
  const now = Date.parse(at);
  const tally = await deliverPriceAlerts({
    store,
    gda,
    dm: discord.dm,
    stopUrl: async () => `${WEB}/alerts/stop?t=stop`,
    now,
    clock: () => now,
  });
  log.push({
    at,
    inGuild,
    gda: requests,
    discord: discord.steps,
    notifications: discord.notifications,
  });
  return { ...discord, requests, tally };
}

const views = process.env.W4_VIEWS_DIR;
const saved: Record<string, string> = {};
const log: unknown[] = [];
let lists: (data: AccountGameLists) => string;
let offer: (body: unknown) => string;
let cleanup: (() => void)[] = [];
let external: ReturnType<typeof vi.fn>;
let caseName = "";

const text = htmlText;

function save(name: string, html: string) {
  if (!views) return;
  mkdirSync(views, { recursive: true });
  writeFileSync(join(views, `${name}.html`), html);
  saved[name] = `${createHash("sha256").update(html).digest("hex")}  ${name}.html\n`;
}

beforeAll(async () => {
  const profile = await createKitSsrRenderer("web/src/lib/AccountGameLists.svelte");
  const selected = await createKitSsrRenderer("web/src/lib/SelectedOffer.svelte");
  cleanup = [profile.cleanup, selected.cleanup];
  lists = (data) => profile.renderPage({}, { lists: data, notSaved: false, alertsEnabled: true });
  offer = (body) =>
    selected.renderPage(
      {},
      {
        name: KESTREL.name,
        slug: KESTREL.slug,
        offer: selectedOffer(body, {
          gameId: "a1000000-0000-4000-8000-000000000003",
          store: "steam",
          productId: "9900001",
          region: "us",
        }),
      },
    );
});

beforeEach((context) => {
  caseName = context.task.name;
  log.push({ case: caseName });
  external = vi.fn(async () => {
    throw new Error("external request");
  });
  vi.stubGlobal("fetch", external);
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  expect(external).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

afterAll(() => {
  for (const done of cleanup) done();
  if (!views) return;
  const notifications = `${log.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
  writeFileSync(join(views, "notifications.jsonl"), notifications);
  saved.log = `${createHash("sha256").update(notifications).digest("hex")}  notifications.jsonl\n`;
  writeFileSync(join(views, "SHA256SUMS"), Object.values(saved).join(""));
});

describe("W4 price alert for a synthetic member", () => {
  it("keeps signing in, saving, requesting an alert and linking Steam as separate steps", async () => {
    const visitor = account();
    const noon = recorded.find((r) => r.label === "steam 12:00")?.body;
    const offerView = offer(noon);
    save("1-visitor-offer", offerView);
    expect(text(offerView)).toContain("Price USD 20.00");
    expect(await visitor.post("game=%2Fgames%2Fkestrel-run&list=wishlist", 401)).toBe(401);
    expect(visitor.view().wishlist).toEqual([]);

    const member = account();
    const signedIn = lists(member.view());
    save("2-signed-in", signedIn);
    expect(text(signedIn)).toContain("Your wishlist is empty.");
    expect(text(signedIn)).toContain(
      "No owned catalog games yet. Owned games come from Steam library sync.",
    );

    expect(await member.post("game=%2Fgames%2Fkestrel-run&list=wishlist")).toBe(
      "/profile#account-games",
    );
    const savedView = lists(member.view());
    save("3-saved-without-steam-link", savedView);
    expect(text(savedView)).toContain("Kestrel Run Remove No Discord price alert.");
    expect(member.view().owned).toEqual([]);

    expect(await member.post("game=kestrel-run&alert=20.00&channel=discord")).toBe(
      "/profile#account-games",
    );
    const alertView = lists(member.view());
    save("4-alert-requested", alertView);
    expect(text(alertView)).toContain("Discord DM when the US Steam price is $20.00 or less.");
  });

  it("sends one local notification at the 12:00 quote that meets the $20.00 target, never on replay", async () => {
    const member = account();
    await member.post("game=kestrel-run&list=wishlist");
    await member.post("game=quiet-harbor&list=wishlist");
    await member.post("game=kestrel-run&alert=20&channel=discord");
    const target = /Discord DM when the US Steam price is (\$[\d.]+) or less/.exec(
      text(lists(member.view())),
    )?.[1];

    const nine = await run(member.store, NINE);
    expect(nine.tally).toMatchObject({ games: 1, priced: 1, members: 0 });
    expect(nine.notifications).toEqual([]);

    const noon = await run(member.store, NOON);
    const quote = recorded.find((r) => r.label === "steam offer 12:00")?.body.prices?.[0]?.price;
    log.push({
      displayedTarget: target,
      quote: { at: NOON, finalMinor: quote?.finalMinor, currency: quote?.currency },
    });
    expect([target, quote?.finalMinor, quote?.currency]).toEqual(["$20.00", 2000, "USD"]);
    expect(noon.notifications).toEqual([
      `- Kestrel Run: $20.00 on Steam <https://store.steampowered.com/app/9900001/?cc=us>\nStop price alerts: <${WEB}/alerts/stop?t=stop>`,
    ]);
    expect(noon.requests).toEqual(["/v1/prices/steam/9900001?region=us"]);
    save("5-after-notification", lists(member.view()));

    const replay = await run(member.store, NOON);
    expect(replay.notifications).toEqual([]);
    expect(replay.requests).toEqual([]);
    expect(text(lists(member.view()))).toContain("Kestrel Run Remove No Discord price alert.");
  });

  it("sends nothing after the member turns the alert off", async () => {
    const member = account();
    await member.post("game=kestrel-run&list=wishlist");
    await member.post("game=kestrel-run&alert=20&channel=discord");
    expect(await member.post("game=kestrel-run&alert=off")).toBe("/profile#account-games");
    save("6-cancelled", lists(member.view()));
    const noon = await run(member.store, NOON);
    expect(noon.notifications).toEqual([]);
    expect(noon.requests).toEqual([]);
  });

  it("sends nothing to a member who left the Discord server, and keeps the alert", async () => {
    const member = account();
    await member.post("game=kestrel-run&list=wishlist");
    await member.post("game=kestrel-run&alert=20&channel=discord");
    const noon = await run(member.store, NOON, false);
    expect(noon.notifications).toEqual([]);
    expect(noon.steps).toEqual(["/users/@me/channels", `/guilds/${GUILD}/members/${MEMBER}`]);
    expect(noon.tally).toMatchObject({ skip: 1, sent: 0, fired: 0 });
    expect(member.view().alerts).toEqual({
      "kestrel-run": { belowCents: 2000, email: false, discord: true },
    });
  });

  it("refuses an alert on a game without a Steam app ID and never calls it active", async () => {
    const member = account();
    await member.post("game=lantern-moor&list=wishlist");
    expect(await member.post("game=lantern-moor&alert=20&channel=discord")).toBe(
      "/profile?games=not-saved#account-games",
    );
    const html = lists(member.view());
    save("7-unsupported-no-app-id", html);
    expect(text(html)).toContain(
      "Lantern Moor Remove Price alerts require a linked Steam listing.",
    );
    expect(text(html)).not.toContain("Discord DM when");
    expect(html).not.toContain('aria-label="Save alert for Lantern Moor"');
    const noon = await run(member.store, NOON);
    expect(noon.notifications).toEqual([]);
    expect(noon.requests).toEqual([]);
  });

  it("refuses an alert on Steam app 9900002, which Game Data API does not track", async () => {
    const { gda, requests } = recordedGda(NOON);
    const member = account(gda);
    await member.post("game=ember-ward&list=wishlist");
    expect(await member.post("game=ember-ward&alert=20&channel=discord")).toBe(
      "/profile?games=not-saved#account-games",
    );
    expect(requests).toEqual(["/v1/prices/steam/9900002?region=us"]);
    const html = lists(await member.profile());
    save("8-untracked-9900002-refused", html);
    expect(text(html)).toContain("Ember Ward Remove No Discord price alert.");
    expect(text(html)).not.toContain("Discord DM when");
    const noon = await run(member.store, NOON);
    expect(noon.notifications).toEqual([]);
    expect(noon.requests).toEqual([]);
  });

  it("refuses to save an alert while Game Data API cannot confirm the Steam app", async () => {
    const offline = account(recordedGda("2026-12-02T00:00:00.000Z").gda);
    await offline.post("game=kestrel-run&list=wishlist");
    expect(await offline.post("game=kestrel-run&alert=20&channel=discord")).toBe(
      "/profile?games=not-saved#account-games",
    );
    const unconfigured = account(null);
    await unconfigured.post("game=kestrel-run&list=wishlist");
    expect(await unconfigured.post("game=kestrel-run&alert=20&channel=discord")).toBe(
      "/profile?games=not-saved#account-games",
    );
    expect(offline.view().alerts).toEqual({});
    expect(unconfigured.view().alerts).toEqual({});
  });

  it("lists an earlier alert on untracked app 9900002 as unpriced, clearable and never sent", async () => {
    const { gda, requests } = recordedGda(NOON);
    const member = account(gda);
    await member.post("game=kestrel-run&list=wishlist");
    await member.post("game=ember-ward&list=wishlist");
    await member.post("game=kestrel-run&alert=20&channel=discord");
    member.seed("ember-ward", { belowCents: 2000, email: false, discord: true });
    requests.length = 0;
    const html = lists(await member.profile());
    save("9-untracked-9900002-earlier-alert", html);
    expect(requests).toEqual(["/v1/prices/steam?ids=9900001,9900002&region=us"]);
    expect(text(html)).toContain(
      "Ember Ward Remove Price alerts require a linked Steam listing. Turn off alert",
    );
    expect(text(html)).toContain("Kestrel Run Remove Discord DM when the US Steam price is $20.00");
    expect(text(html)).not.toContain("Ember Ward Remove Discord DM when");
    expect(html).not.toContain('aria-label="Save alert for Ember Ward"');
    expect(html).toContain('aria-label="Turn off alert for Ember Ward"');
    const noon = await run(member.store, NOON);
    expect(noon.notifications).toHaveLength(1);
    expect(noon.notifications[0]).not.toContain("Ember Ward");

    const unread = lists(await member.profile(recordedGda("2026-12-02T00:00:00.000Z").gda));
    expect(text(unread)).toContain(
      "Ember Ward Remove Discord DM when the US Steam price is $20.00",
    );
  });

  it("sends nothing and asks no one while price alert delivery is off", async () => {
    const env = {
      ...flags,
      ACCOUNT_PRICE_ALERTS_ENABLED: "false",
      DISCORD_BOT_TOKEN: "bot",
      DISCORD_GUILD_ID: GUILD,
      ALERT_STOP_SECRET: "s".repeat(32),
      GDA_ENABLED: "true",
      GDA_API_URL: GDA,
      GDA_API_KEY: "k",
      APP_URL: WEB,
    };
    const noon = Date.parse(NOON);
    expect(alertDeliveryDue(env, noon)).toBe(false);
    expect(alertDeliveryDue({ ...env, ACCOUNT_PRICE_ALERTS_ENABLED: "true" }, noon)).toBe(true);
    const db = vi.fn(() => {
      throw new Error("database touched");
    });
    await hourlyPriceAlerts(env, noon, db, noon);
    expect(db).not.toHaveBeenCalled();
  });

  it("keeps an unrelated wishlist game out of the offer, the provider requests and the notification", async () => {
    const member = account();
    await member.post("game=quiet-harbor&list=wishlist");
    await member.post("game=kestrel-run&list=wishlist");
    await member.post("game=kestrel-run&alert=20&channel=discord");
    const noon = await run(member.store, NOON);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const seen = JSON.stringify([
      noon,
      offer(recorded.find((r) => r.label === "steam 12:00")?.body),
      vi.mocked(console.info).mock.calls,
      errors.mock.calls,
    ]);
    expect(noon.notifications).toHaveLength(1);
    expect(seen).not.toMatch(/Quiet Harbor|quiet-harbor|9900004/);
    expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain(MEMBER);
    expect(text(lists(member.view()))).toContain("Only you can see these lists.");
  });
});
