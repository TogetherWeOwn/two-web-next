import { sql } from "drizzle-orm";
import type { Db } from "../db";
import { games } from "../db/catalog-schema";
import { memberGameLists, users } from "../db/schema";
import { discordFetch } from "../discord-http";
import type { Env } from "../env";
import { accountPriceAlertsEnabled } from "./account-list-route";
import type { GdaClient } from "./gda";

// Price alert delivery (flag-off): hourly, match current members' active Discord
// alerts against GDA's US Steam price and send one DM per member. An alert fires
// once: the claim clears it like a member's own clear, so no send history is kept.
// Email alerts stay stored and unsent until email delivery exists.

export const ALERT_GAMES_PER_RUN = 40;
const GDA_CONCURRENCY = 5;
/** GDA serves a priced quote for up to 72 hours after its last check. */
const QUOTE_TTL_MS = 72 * 3_600_000;
const DISCORD_API = "https://discord.com/api/v10";

type DeliveryEnv = Parameters<typeof accountPriceAlertsEnabled>[0] &
  Pick<Env, "DISCORD_BOT_TOKEN" | "APP_URL">;

/** Off unless the alert flag is on; runs on the first 10-minute cron of each UTC hour. */
export const alertDeliveryDue = (env: DeliveryEnv, scheduledTime: number) =>
  accountPriceAlertsEnabled(env) &&
  (env.DISCORD_BOT_TOKEN ?? "").trim() !== "" &&
  new Date(scheduledTime).getUTCMinutes() < 10;

export type DueGame = { igdbId: number; slug: string; name: string; steamAppId: string };
export type Claimed = { memberId: string; belowCents: number; email: boolean; setAt: string };
export type Fired = DueGame & Claimed & { priceCents: number };

const lists = memberGameLists;
// Active = a current member's Discord alert on a published wishlist entry,
// set after the row's last list change (the stale-alert rule from #3255).
const activeDiscord = sql`l.list = 'wishlist' AND l.alert_discord
  AND l.alert_set_at > l.added_at
  AND EXISTS (SELECT 1 FROM ${users} u WHERE u.id = l.member_id AND u.member)`;

export function alertDeliveryStore(db: Db) {
  return {
    /** Published Steam games with an active alert, in random order so a capped run is fair. */
    async dueGames(limit: number): Promise<DueGame[]> {
      return db.execute<DueGame>(sql`
        SELECT g.igdb_id AS "igdbId", g.slug, g.name, g.steam_app_id::text AS "steamAppId"
        FROM ${games} g
        WHERE g.allowlisted AND g.fetched_at IS NOT NULL AND g.steam_app_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM ${lists} l WHERE l.igdb_id = g.igdb_id AND ${activeDiscord})
        ORDER BY random() LIMIT ${limit}`);
    },

    /** Clear and return the active alerts at or above the price; a concurrent run skips them. */
    async claim(igdbId: number, priceCents: number): Promise<Claimed[]> {
      return db.execute<Claimed>(sql`
        WITH due AS (
          SELECT l.member_id, l.igdb_id, l.alert_below_cents, l.alert_email, l.alert_set_at
          FROM ${lists} l
          WHERE l.igdb_id = ${igdbId} AND ${activeDiscord} AND l.alert_below_cents >= ${priceCents}
          FOR UPDATE OF l SKIP LOCKED)
        UPDATE ${lists} l SET alert_below_cents = NULL, alert_email = false,
          alert_discord = false, alert_set_at = NULL
        FROM due WHERE l.member_id = due.member_id AND l.igdb_id = due.igdb_id
        RETURNING due.member_id AS "memberId", due.alert_below_cents AS "belowCents",
          due.alert_email AS "email", due.alert_set_at::text AS "setAt"`);
    },

    /** Put back an alert whose DM failed transiently, unless the member changed the row since. */
    async restore(igdbId: number, alert: Claimed): Promise<void> {
      await db.execute(sql`
        UPDATE ${lists} SET alert_below_cents = ${alert.belowCents}, alert_email = ${alert.email},
          alert_discord = true, alert_set_at = ${alert.setAt}::timestamptz
        WHERE member_id = ${alert.memberId} AND igdb_id = ${igdbId} AND list = 'wishlist'
          AND alert_set_at IS NULL AND added_at < ${alert.setAt}::timestamptz`);
    },
  };
}

/** The US Steam price in cents, or null for a failed, unpriced, stale or non-USD quote. */
export async function usSteamCents(gda: GdaClient, appId: string, now: number) {
  const result = await gda.steamPrices(appId, "us");
  const entry = result.ok ? result.data.prices[0] : undefined;
  if (entry?.status !== "priced") return null;
  const { currency, exponent, finalMinor } = entry.price;
  const checked = Date.parse(entry.checkedAt ?? "");
  const fresh = checked <= now && now - checked < QUOTE_TTL_MS;
  return currency === "USD" && exponent === 2 && fresh ? finalMinor : null;
}

const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;
// Keeps a DM under Discord's 2,000-character limit: 8 lines of at most ~210 characters.
const DM_GAME_LINES = 8;
const MAX_NAME = 80;

export function alertMessage(fired: Fired[], appUrl: string) {
  const link = (path: string) => new URL(path, appUrl).href;
  const name = (n: string) => (n.length > MAX_NAME ? `${n.slice(0, MAX_NAME - 1)}…` : n);
  const more = fired.length - DM_GAME_LINES;
  return [
    "Together We Own price alert:",
    ...fired
      .slice(0, DM_GAME_LINES)
      .map(
        (f) =>
          `- ${name(f.name)} is ${usd(f.priceCents)} on Steam (your alert: ${usd(f.belowCents)}) ${link(`/games/${f.slug}`)}`,
      ),
    ...(more > 0 ? [`- and ${more} more of your wishlist games`] : []),
    `These alerts are now off. Set new ones or manage alerts on your profile: ${link("/profile#account-games")}`,
  ].join("\n");
}

/** sent; refused (DMs closed or a permanent error: the alert stays used); retry (put it back). */
export type DmOutcome = "sent" | "refused" | "retry";

export function discordDm(botToken: string, transport: typeof fetch = fetch) {
  const post = (path: string, body: unknown) =>
    discordFetch(
      `${DISCORD_API}${path}`,
      {
        method: "POST",
        headers: { authorization: `Bot ${botToken}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      transport,
    );
  const outcome = (status: number): DmOutcome =>
    status === 429 || status >= 500 ? "retry" : "refused";
  return async (memberId: string, content: string): Promise<DmOutcome> => {
    try {
      const channel = await post("/users/@me/channels", { recipient_id: memberId });
      if (!channel.ok) return outcome(channel.status);
      const { id } = (await channel.json()) as { id?: unknown };
      if (typeof id !== "string" || !/^[0-9]{1,20}$/.test(id)) return "retry";
      const sent = await post(`/channels/${id}/messages`, {
        content,
        allowed_mentions: { parse: [] },
      });
      return sent.ok ? "sent" : outcome(sent.status);
    } catch {
      return "retry";
    }
  };
}

type Deps = {
  store: ReturnType<typeof alertDeliveryStore>;
  gda: GdaClient;
  dm: (memberId: string, content: string) => Promise<DmOutcome>;
  appUrl: string;
  now: number;
};

/** One pass. Never throws; logs counts only, never members, games or prices. */
export async function deliverPriceAlerts({ store, gda, dm, appUrl, now }: Deps) {
  const tally = { games: 0, priced: 0, fired: 0, sent: 0, refused: 0, restored: 0, failed: 0 };
  try {
    const due = await store.dueGames(ALERT_GAMES_PER_RUN);
    tally.games = due.length;
    const byMember = new Map<string, Fired[]>();
    for (let i = 0; i < due.length; i += GDA_CONCURRENCY) {
      const batch = due.slice(i, i + GDA_CONCURRENCY);
      const prices = await Promise.all(
        batch.map((g) => usSteamCents(gda, g.steamAppId, now).catch(() => null)),
      );
      for (const [j, game] of batch.entries()) {
        const priceCents = prices[j];
        if (priceCents == null) continue;
        tally.priced++;
        for (const alert of await store.claim(game.igdbId, priceCents)) {
          tally.fired++;
          const fired = byMember.get(alert.memberId) ?? [];
          byMember.set(alert.memberId, [...fired, { ...game, ...alert, priceCents }]);
        }
      }
    }
    // One DM per member. After a rate limit or outage, put the rest back for the next run.
    let halted = false;
    for (const [memberId, fired] of byMember) {
      const result = halted ? "retry" : await dm(memberId, alertMessage(fired, appUrl));
      if (result === "retry") {
        halted = true;
        for (const f of fired) await store.restore(f.igdbId, f);
        tally.restored += fired.length;
      } else tally[result]++;
    }
  } catch {
    tally.failed = 1;
  }
  console.info({ event: "price_alerts", ...tally });
  return tally;
}
