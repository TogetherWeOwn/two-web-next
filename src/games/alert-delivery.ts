import { type SQL, sql } from "drizzle-orm";
import type { Db } from "../db";
import { gameDeals, games, storeAffiliateConfigs } from "../db/catalog-schema";
import { memberAlertEmails, memberGameLists, users } from "../db/schema";
import { MAX_ALERT_CENTS } from "./account-lists";
import type { GdaClient } from "./gda";

const QUOTE_TTL_MS = 72 * 3_600_000;
// Waits before each try to record a send whose transaction was lost.
const RECORD_AGAIN_MS = [0, 1_000, 5_000, 20_000];
const MAX_DM_CHARS = 2_000;

export type DueGame = { igdbId: number; slug: string; name: string; steamAppId: string };
/** `cents` and `checkedAt` are null when Game Data API lists the game without a price. */
export type Quote = {
  igdbId: number;
  steamAppId: string;
  cents: number | null;
  checkedAt: string | null;
};
export type Fired = {
  igdbId: number;
  slug: string;
  name: string;
  steamAppId: string;
  priceCents: number;
};

const lists = memberGameLists;
const published = sql`g.allowlisted AND g.fetched_at IS NOT NULL`;
const activeAlert = sql`l.list = 'wishlist'
  AND l.alert_added_at = l.added_at
  AND EXISTS (SELECT 1 FROM ${users} u WHERE u.id = l.member_id AND u.member)`;
// Check validity at each statement because an offer can expire during delivery.
// Game Data API never prices a free game. As on /deals, a current zero from our check stands then.
const matching = (quotes: Quote[], where: SQL) => sql`
  FROM ${lists} l JOIN ${games} g ON g.igdb_id = l.igdb_id
  JOIN (VALUES ${sql.join(
    quotes.map(
      (q) =>
        sql`(${q.igdbId}::integer, ${q.steamAppId}::bigint, ${q.cents}::integer, ${q.checkedAt}::timestamptz)`,
    ),
    sql`, `,
  )}) AS q(igdb_id, app_id, cents, checked_at)
    ON q.igdb_id = l.igdb_id AND g.steam_app_id = q.app_id
  CROSS JOIN LATERAL (SELECT coalesce((SELECT d.price_minor FROM ${gameDeals} d
    JOIN ${storeAffiliateConfigs} s USING (store_key)
    WHERE d.store_key = 'steam' AND d.offer_key = q.app_id::text AND d.currency = 'USD'
      AND s.enabled AND s.network = 'steam'
      AND d.observed_at <= statement_timestamp() AND d.valid_until > statement_timestamp()
      AND CASE WHEN q.checked_at IS NULL THEN d.price_minor = 0
        ELSE d.observed_at > q.checked_at END), q.cents) AS cents) p
  WHERE ${published} AND l.alert_below_cents >= p.cents AND ${where}`;

async function redacted<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch {
    throw new Error("Price alert store query failed");
  }
}

type Recipient = { id: string; address: string };

export function alertDeliveryStore(db: Db, channel: "discord" | "email" = "discord") {
  const [sendColumn, keepColumn] =
    channel === "email"
      ? [sql`alert_email`, sql`alert_discord`]
      : [sql`alert_discord`, sql`alert_email`];
  const active =
    channel === "discord"
      ? sql`${activeAlert} AND l.alert_discord`
      : sql`
    ${activeAlert} AND l.alert_email AND EXISTS (SELECT 1 FROM ${memberAlertEmails} e
      WHERE e.member_id = l.member_id AND e.confirmed_at IS NOT NULL)`;
  return {
    async dueGames(limit: number): Promise<DueGame[]> {
      return redacted(() =>
        db.execute<DueGame>(sql`
        SELECT g.igdb_id AS "igdbId", g.slug, g.name, g.steam_app_id::text AS "steamAppId"
        FROM ${games} g
        WHERE ${published} AND g.steam_app_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM ${lists} l WHERE l.igdb_id = g.igdb_id AND ${active})
        ORDER BY random() LIMIT ${limit}`),
      );
    },

    async dueMembers(quotes: Quote[], limit: number): Promise<string[]> {
      if (quotes.length === 0) return [];
      const rows = await redacted(() =>
        db.execute<{ memberId: string }>(sql`
        SELECT "memberId" FROM (SELECT DISTINCT l.member_id AS "memberId"
          ${matching(quotes, active)}) m ORDER BY random() LIMIT ${limit}`),
      );
      return rows.map((r) => r.memberId);
    },

    /**
     * Send the member's matched alerts and turn off the channel on the ones
     * `send` names, then commit. A per-member advisory lock makes a concurrent
     * run skip the member, and catalog rows are share-locked so a refresh skips
     * the game. Delivery locks no users or alert row while `send` runs, so a
     * member's own saves and sign-in never wait on Discord. The clear applies
     * only to alerts still set as they were read: one changed or cleared during
     * the send stays as the member left it. `send` calls `current()` right
     * before posting, to name only alerts still set at that check. A cancel that
     * commits between that check and the post is not seen. When `send` returns
     * null, nothing changes. If the transaction is lost after a send, the clear
     * runs again on another connection. If that fails too, the alerts stay
     * active and the next run may send again. Callers open the DM channel before
     * calling, so `send` is a short membership check and the message.
     */
    async deliver(
      memberId: string,
      quotes: Quote[],
      send: (
        fired: Fired[],
        current: () => Promise<Fired[]>,
        recipient?: Recipient,
      ) => Promise<Fired[] | null>,
    ): Promise<number | null> {
      if (quotes.length === 0) return 0;
      let used = Promise.resolve<[number, string][]>([]);
      const asRead = (pairs: [number, string][]) =>
        sql`(VALUES ${sql.join(
          pairs.map(([id, at]) => sql`(${id}::integer, ${at}::timestamptz)`),
          sql`, `,
        )}) AS s(igdb_id, set_at)`;
      const still = sql`l.member_id = ${memberId} AND l.igdb_id = s.igdb_id
        AND l.alert_set_at = s.set_at AND ${active}`;
      const clear = async (conn: Pick<Db, "execute">, sent: [number, string][]) => {
        const cleared = await conn.execute(sql`
          UPDATE ${lists} AS l SET ${sendColumn} = false,
            alert_below_cents = CASE WHEN l.${keepColumn} THEN l.alert_below_cents END,
            alert_set_at = CASE WHEN l.${keepColumn} THEN l.alert_set_at END,
            alert_added_at = CASE WHEN l.${keepColumn} THEN l.alert_added_at END
          FROM ${asRead(sent)} WHERE ${still} RETURNING l.igdb_id`);
        return cleared.length;
      };
      const work = () =>
        db.transaction(async (tx) => {
          const [claim] = await tx.execute<{ got: boolean }>(sql`
          SELECT pg_try_advisory_xact_lock(hashtextextended(${`price-alert:${memberId}`}, 0)) AS got`);
          if (!claim?.got) return 0;
          const [recipient] =
            channel === "email"
              ? await tx.execute<Recipient>(sql`
            SELECT id, address FROM ${memberAlertEmails}
            WHERE member_id = ${memberId} AND confirmed_at IS NOT NULL FOR SHARE`)
              : [];
          if (channel === "email" && !recipient) return 0;
          const matched = sql`
          SELECT l.igdb_id AS "igdbId", g.slug, g.name, q.app_id::text AS "steamAppId",
            p.cents AS "priceCents", l.alert_set_at::text AS "setAt"
            ${matching(quotes, sql`${active} AND l.member_id = ${memberId}`)}
          ORDER BY l.igdb_id`;
          const rows = await tx.execute<Fired & { setAt: string }>(
            sql`${matched} FOR SHARE OF g SKIP LOCKED`,
          );
          if (rows.length === 0) return 0;
          const read = new Map(rows.map((r) => [r.igdbId, r.setAt]));
          const fired = rows.map(({ setAt: _, ...f }) => f);
          const copies = (list: Fired[]) => list.map((f) => ({ ...f }));
          // Reads the price again too: the deals sync runs beside this one and can commit a rise.
          const current = async () => {
            const live = await tx.execute<Fired & { setAt: string }>(matched);
            return live
              .filter((r) => read.get(r.igdbId) === r.setAt)
              .map(({ setAt: _, ...f }) => f);
          };
          used = send(copies(fired), current, recipient).then((list) => {
            const ids = new Set(list?.map((f) => f.igdbId));
            return [...read].filter(([id]) => ids.has(id));
          });
          const sent = await used;
          return sent.length ? clear(tx, sent) : null;
        });
      return redacted(async () => {
        try {
          return await work();
        } catch (error) {
          // A lost connection ends the transaction at once, even while `send` still runs.
          const sent = await used.catch(() => []);
          for (const ms of sent.length ? RECORD_AGAIN_MS : []) {
            await new Promise((resolve) => setTimeout(resolve, ms));
            const cleared = await clear(db, sent).catch(() => null);
            if (cleared !== null) return cleared;
          }
          throw error;
        }
      });
    },
  };
}

/**
 * The US Steam price in cents, with no cents for a game listed without a price, or null for a
 * failed, unavailable, stale, non-USD or out-of-range quote.
 */
export async function usSteamQuote(gda: GdaClient, appId: string, now: number) {
  const result = await gda.steamPrices(appId, "us");
  const entry = result.ok ? result.data.prices[0] : undefined;
  if (entry?.status === "no_price") return { cents: null, checkedAt: null };
  if (entry?.status !== "priced") return null;
  const { currency, exponent, finalMinor } = entry.price;
  const checked = Date.parse(entry.checkedAt ?? "");
  const fresh = checked <= now && now - checked < QUOTE_TTL_MS;
  const usable = currency === "USD" && exponent === 2 && finalMinor <= MAX_ALERT_CENTS;
  return usable && fresh ? { cents: finalMinor, checkedAt: new Date(checked).toISOString() } : null;
}

const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const plainTitle = (name: string) =>
  [...name.replace(/\s+/g, " ").replace(BIDI, "")]
    .slice(0, 80)
    .join("")
    .replace(/:\/\//g, ":\u200b//");
const discordTitle = (name: string) => plainTitle(name).replace(/[\\*_~`|[\]()<>#]/g, "\\$&");

/**
 * The DM and the games it names, or null if none fit; unnamed games stay active
 * for a later run. The ruling limits a DM to each game, its price, a store link
 * and the stop link. Steam store links earn no commission, so none carries an
 * affiliate label; a commission-earning link must add one. Angle brackets ask
 * Discord not to preview a link.
 */
export function alertMessage(fired: Fired[], stopUrl: string) {
  const footer = `Stop price alerts: <${stopUrl}>`;
  const lines: string[] = [];
  const shown: Fired[] = [];
  for (const f of fired) {
    const store = `https://store.steampowered.com/app/${f.steamAppId}/?cc=us`;
    const line = `- ${discordTitle(f.name)}: ${usd(f.priceCents)} on Steam <${store}>`;
    if ([...lines, line, footer].join("\n").length > MAX_DM_CHARS) break;
    lines.push(line);
    shown.push(f);
  }
  return shown.length ? { content: [...lines, footer].join("\n"), shown } : null;
}

export function emailAlertBody(fired: Fired[]) {
  return fired
    .map(
      (f) =>
        `${plainTitle(f.name)}: ${usd(f.priceCents)} on Steam\nhttps://store.steampowered.com/app/${f.steamAppId}/`,
    )
    .join("\n\n");
}
