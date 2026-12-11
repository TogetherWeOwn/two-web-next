import { type SQL, sql } from "drizzle-orm";
import type { Db } from "../db";
import { games } from "../db/catalog-schema";
import { memberAlertEmails, memberGameLists, users } from "../db/schema";
import { MAX_ALERT_CENTS } from "./account-lists";
import type { GdaClient } from "./gda";

// Price alert matching for delivery (flag-off; src/games/alert-send.ts sends).
// Each member's matched alerts are sent and their channel is cleared in one
// transaction, so an alert fires once per channel and no send history is kept.

/** GDA serves a priced quote for up to 72 hours after its last check. */
const QUOTE_TTL_MS = 72 * 3_600_000;
const MAX_DM_CHARS = 2_000;

export type DueGame = { igdbId: number; slug: string; name: string; steamAppId: string };
export type Quote = { igdbId: number; steamAppId: string; cents: number };
export type Fired = {
  igdbId: number;
  slug: string;
  name: string;
  steamAppId: string;
  priceCents: number;
};

const lists = memberGameLists;
const published = sql`g.allowlisted AND g.fetched_at IS NOT NULL`;
// Active = a current member's alert on a wishlist entry, set after the
// row's last list change (the stale-alert rule from #3255).
const activeAlert = sql`l.list = 'wishlist'
  AND l.alert_set_at > l.added_at
  AND EXISTS (SELECT 1 FROM ${users} u WHERE u.id = l.member_id AND u.member)`;
/** Alerts at or above a quote for the game's current Steam app, on a still-published game. */
const matching = (quotes: Quote[], where: SQL) => sql`
  FROM ${lists} l JOIN ${games} g ON g.igdb_id = l.igdb_id
  JOIN (VALUES ${sql.join(
    quotes.map((q) => sql`(${q.igdbId}::integer, ${q.steamAppId}::bigint, ${q.cents}::integer)`),
    sql`, `,
  )}) AS q(igdb_id, app_id, cents) ON q.igdb_id = l.igdb_id AND g.steam_app_id = q.app_id
  WHERE ${published} AND l.alert_below_cents >= q.cents AND ${where}`;

// Driver errors carry bound parameters (member IDs, games); callers get a bare error.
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
    /** Published Steam games with an active alert, in random order so a capped run is fair. */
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

    /** In random order, so members a run skips can't hold back the rest. */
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
     * before posting, to name only alerts still set as read. When `send`
     * returns null, nothing changes. If the transaction rolls back after a
     * send, the alerts stay active and the next run may send again. Callers
     * open the DM channel before calling, so `send` is a short membership check
     * and the message.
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
      return redacted(() =>
        db.transaction(async (tx) => {
          const [claim] = await tx.execute<{ got: boolean }>(sql`
          SELECT pg_try_advisory_xact_lock(hashtextextended(${`price-alert:${memberId}`}, 0)) AS got`);
          if (!claim?.got) return 0;
          // A withdrawal either wins before this read or waits for this send.
          const [recipient] =
            channel === "email"
              ? await tx.execute<Recipient>(sql`
            SELECT id, address FROM ${memberAlertEmails}
            WHERE member_id = ${memberId} AND confirmed_at IS NOT NULL FOR SHARE`)
              : [];
          if (channel === "email" && !recipient) return 0;
          const rows = await tx.execute<Fired & { setAt: string }>(sql`
          SELECT l.igdb_id AS "igdbId", g.slug, g.name, q.app_id::text AS "steamAppId",
            q.cents AS "priceCents", l.alert_set_at::text AS "setAt"
            ${matching(quotes, sql`${active} AND l.member_id = ${memberId}`)}
          ORDER BY l.igdb_id FOR SHARE OF g SKIP LOCKED`);
          if (rows.length === 0) return 0;
          // Snapshot what was read: `send` gets copies and cannot widen the clear.
          const read = new Map(rows.map((r) => [r.igdbId, r.setAt]));
          const fired = rows.map(({ setAt: _, ...f }) => f);
          const asRead = (pairs: [number, string][]) =>
            sql`(VALUES ${sql.join(
              pairs.map(([id, at]) => sql`(${id}::integer, ${at}::timestamptz)`),
              sql`, `,
            )}) AS s(igdb_id, set_at)`;
          const still = sql`l.member_id = ${memberId} AND l.igdb_id = s.igdb_id
            AND l.alert_set_at = s.set_at AND ${active}`;
          const copies = (list: Fired[]) => list.map((f) => ({ ...f }));
          const current = async () => {
            const live = await tx.execute<{ igdbId: number }>(sql`
            SELECT l.igdb_id AS "igdbId" FROM ${lists} l, ${asRead([...read])} WHERE ${still}`);
            const ids = new Set(live.map((r) => r.igdbId));
            return copies(fired.filter((f) => ids.has(f.igdbId)));
          };
          const sent = new Set(
            (await send(copies(fired), current, recipient))?.map((f) => f.igdbId),
          );
          const used = [...read].filter(([id]) => sent.has(id));
          if (used.length === 0) return null;
          // Only the channel that sent is used up.
          const cleared = await tx.execute(sql`
          UPDATE ${lists} AS l SET ${sendColumn} = false,
            alert_below_cents = CASE WHEN l.${keepColumn} THEN l.alert_below_cents END,
            alert_set_at = CASE WHEN l.${keepColumn} THEN l.alert_set_at END
          FROM ${asRead(used)} WHERE ${still} RETURNING l.igdb_id`);
          return cleared.length;
        }),
      );
    },
  };
}

/** The US Steam price in cents, or null for a failed, unpriced, stale, non-USD or out-of-range quote. */
export async function usSteamCents(gda: GdaClient, appId: string, now: number) {
  const result = await gda.steamPrices(appId, "us");
  const entry = result.ok ? result.data.prices[0] : undefined;
  if (entry?.status !== "priced") return null;
  const { currency, exponent, finalMinor } = entry.price;
  const checked = Date.parse(entry.checkedAt ?? "");
  const fresh = checked <= now && now - checked < QUOTE_TTL_MS;
  const usable = currency === "USD" && exponent === 2 && finalMinor <= MAX_ALERT_CENTS;
  return usable && fresh ? finalMinor : null;
}

// Direction overrides and isolates: a title can't reorder the price text after it.
const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;
/** One bounded line of text that keeps catalog URLs from autolinking. */
const plainTitle = (name: string) =>
  [...name.replace(/\s+/g, " ").replace(BIDI, "")] // code points, so a cut never splits a character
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
    const store = `https://store.steampowered.com/app/${f.steamAppId}/`;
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
