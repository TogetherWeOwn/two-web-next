import { type SQL, sql } from "drizzle-orm";
import type { Db } from "../db";
import { games } from "../db/catalog-schema";
import { memberAlertDeliveries, memberAlertEmails, memberGameLists, users } from "../db/schema";
import { MAX_ALERT_CENTS } from "./account-lists";
import type { GdaClient } from "./gda";

const QUOTE_TTL_MS = 72 * 3_600_000;
const MAX_DM_CHARS = 2_000;
const RECONCILE_BATCH_SIZE = 200;
export const DEFAULT_ALERT_DELIVERY_LEASE_MS = 15_000;

export type DueGame = { igdbId: number; slug: string; name: string; steamAppId: string };
export type Quote = { igdbId: number; steamAppId: string; cents: number };
export type Fired = {
  igdbId: number;
  slug: string;
  name: string;
  steamAppId: string;
  priceCents: number;
};
export type Recipient = { id: string; address: string };
export type AlertDeliveryOptions = {
  leaseMs?: number;
  dedupWindowMs?: number;
};
export type ClaimedDelivery = {
  deliveryKey: string;
  fired: Fired[];
  recipient?: Recipient;
  reclaimed: boolean;
};

const lists = memberGameLists;
const deliveries = memberAlertDeliveries;
const published = sql`g.allowlisted AND g.fetched_at IS NOT NULL`;
const activeAlert = sql`l.list = 'wishlist'
  AND l.alert_set_at > l.added_at
  AND EXISTS (SELECT 1 FROM ${users} u WHERE u.id = l.member_id AND u.member)`;
const matching = (quotes: Quote[], where: SQL) => sql`
  FROM ${lists} l JOIN ${games} g ON g.igdb_id = l.igdb_id
  JOIN (VALUES ${sql.join(
    quotes.map((q) => sql`(${q.igdbId}::integer, ${q.steamAppId}::bigint, ${q.cents}::integer)`),
    sql`, `,
  )}) AS q(igdb_id, app_id, cents) ON q.igdb_id = l.igdb_id AND g.steam_app_id = q.app_id
  WHERE ${published} AND l.alert_below_cents >= q.cents AND ${where}`;

async function redacted<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch {
    throw new Error("Price alert store query failed");
  }
}

/** Encodes a UUID delivery key as a 22-character base64url Discord nonce (within Discord's 25-char limit). */
export function deliveryNonce(deliveryKey: string): string {
  const hex = deliveryKey.replaceAll("-", "");
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new Error("Invalid delivery key");
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function alertDeliveryStore(
  db: Db,
  channel: "discord" | "email" = "discord",
  options: AlertDeliveryOptions = {},
) {
  const leaseMs = Math.max(1, Math.trunc(options.leaseMs ?? DEFAULT_ALERT_DELIVERY_LEASE_MS));
  const dedupWindowMs = Math.max(0, Math.trunc(options.dedupWindowMs ?? 0));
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
  const notFenced =
    dedupWindowMs > 0
      ? sql`NOT EXISTS (
          SELECT 1 FROM ${deliveries} d
          WHERE d.member_id = l.member_id
            AND d.igdb_id = l.igdb_id
            AND d.channel = ${channel}
            AND d.alert_set_at = l.alert_set_at
            AND NOT (
              d.lease_until <= clock_timestamp()
              AND d.claimed_at > clock_timestamp() - (${dedupWindowMs}::double precision * interval '1 millisecond')
            )
        )`
      : sql`NOT EXISTS (
          SELECT 1 FROM ${deliveries} d
          WHERE d.member_id = l.member_id
            AND d.igdb_id = l.igdb_id
            AND d.channel = ${channel}
            AND d.alert_set_at = l.alert_set_at
        )`;
  const copies = (list: Fired[]) => list.map((f) => ({ ...f }));

  const reconcile = async (): Promise<number> => {
    const expiredFilter =
      dedupWindowMs > 0
        ? sql`d.lease_until <= clock_timestamp()
            AND d.claimed_at <= clock_timestamp() - (${dedupWindowMs}::double precision * interval '1 millisecond')`
        : sql`d.lease_until <= clock_timestamp()`;
    return redacted(async () => {
      const [row] = await db.execute<{ count: number }>(sql`
        WITH expired AS MATERIALIZED (
          SELECT d.member_id, d.igdb_id, d.alert_set_at
          FROM ${deliveries} d
          WHERE d.channel = ${channel} AND ${expiredFilter}
          ORDER BY d.lease_until, d.member_id, d.igdb_id
          LIMIT ${RECONCILE_BATCH_SIZE}
          FOR UPDATE OF d SKIP LOCKED
        ),
        cleared AS (
          UPDATE ${lists} AS l
          SET ${sendColumn} = false,
              alert_below_cents = CASE WHEN l.${keepColumn} THEN l.alert_below_cents END,
              alert_set_at = CASE WHEN l.${keepColumn} THEN l.alert_set_at END
          FROM expired e
          WHERE l.member_id = e.member_id
            AND l.igdb_id = e.igdb_id
            AND l.alert_set_at = e.alert_set_at
            AND l.${sendColumn}
          RETURNING l.igdb_id
        ),
        removed AS (
          DELETE FROM ${deliveries} d
          USING expired e
          WHERE d.member_id = e.member_id
            AND d.igdb_id = e.igdb_id
            AND d.channel = ${channel}
            AND d.alert_set_at = e.alert_set_at
          RETURNING 1
        )
        SELECT (SELECT count(*)::int FROM removed) AS count`);
      return row?.count ?? 0;
    });
  };

  const claim = async (
    memberId: string,
    quotes: Quote[],
    fit?: (fired: Fired[]) => Fired[],
    pinnedSetAt?: ReadonlyMap<number, string>,
  ): Promise<ClaimedDelivery | null> => {
    if (quotes.length === 0 && dedupWindowMs === 0) return null;
    return redacted(() =>
      db.transaction(async (tx) => {
        const [lock] = await tx.execute<{ got: boolean }>(sql`
          SELECT pg_try_advisory_xact_lock(hashtextextended(${`price-alert:${memberId}`}, 0)) AS got`);
        if (!lock?.got) return null;

        let recipient: Recipient | undefined;
        if (channel === "email") {
          const [found] = await tx.execute<Recipient>(sql`
            SELECT id, address FROM ${memberAlertEmails}
            WHERE member_id = ${memberId} AND confirmed_at IS NOT NULL`);
          if (!found) return null;
          recipient = found;
        }

        // In bounded-window provider-deduplication mode, reclaim an abandoned delivery key
        // strictly within dedupWindowMs without ever adding new games to that key.
        if (dedupWindowMs > 0) {
          const abandoned = await tx.execute<{
            deliveryKey: string;
            igdbId: number;
            alertSetAt: string;
            priceCents: number;
            slug: string | null;
            name: string | null;
            steamAppId: string | null;
            stillActive: boolean;
          }>(sql`
            WITH target AS (
              SELECT delivery_key
              FROM ${deliveries}
              WHERE member_id = ${memberId}
                AND channel = ${channel}
                AND lease_until <= clock_timestamp()
                AND claimed_at > clock_timestamp() - (${dedupWindowMs}::double precision * interval '1 millisecond')
              ORDER BY claimed_at ASC, delivery_key ASC
              LIMIT 1
            )
            SELECT d.delivery_key::text AS "deliveryKey",
              d.igdb_id AS "igdbId",
              d.alert_set_at::text AS "alertSetAt",
              d.price_cents AS "priceCents",
              g.slug,
              g.name,
              g.steam_app_id::text AS "steamAppId",
              (l.member_id IS NOT NULL AND g.igdb_id IS NOT NULL AND ${published} AND ${active}) AS "stillActive"
            FROM target t
            JOIN ${deliveries} d ON d.delivery_key = t.delivery_key AND d.channel = ${channel}
            LEFT JOIN ${lists} l
              ON l.member_id = d.member_id AND l.igdb_id = d.igdb_id AND l.alert_set_at = d.alert_set_at
            JOIN ${games} g ON g.igdb_id = d.igdb_id
            ORDER BY d.igdb_id
            FOR SHARE OF g SKIP LOCKED`);
          if (abandoned.length > 0) {
            const key = abandoned[0]!.deliveryKey;
            const liveRows = abandoned.filter(
              (r) => r.stillActive && r.slug !== null && r.name !== null && r.steamAppId !== null,
            );
            const deadIds = abandoned.filter((r) => !liveRows.includes(r)).map((r) => r.igdbId);
            if (deadIds.length > 0) {
              await tx.execute(sql`
                DELETE FROM ${deliveries}
                WHERE delivery_key = ${key}::uuid
                  AND channel = ${channel}
                  AND igdb_id IN (${sql.join(
                    deadIds.map((id) => sql`${id}::integer`),
                    sql`, `,
                  )})`);
            }
            if (liveRows.length > 0) {
              await tx.execute(sql`
                UPDATE ${deliveries}
                SET lease_until = clock_timestamp() + (${leaseMs}::double precision * interval '1 millisecond')
                WHERE delivery_key = ${key}::uuid AND channel = ${channel}`);
              return {
                deliveryKey: key,
                fired: liveRows.map((r) => ({
                  igdbId: r.igdbId,
                  slug: r.slug!,
                  name: r.name!,
                  steamAppId: r.steamAppId!,
                  priceCents: r.priceCents,
                })),
                recipient,
                reclaimed: true,
              };
            }
          }
        }

        if (quotes.length === 0) return null;

        if (!fit && !pinnedSetAt) {
          const deliveryKey = crypto.randomUUID();
          const claimed = await tx.execute<Fired>(sql`
            WITH matched AS MATERIALIZED (
              SELECT l.member_id, l.igdb_id, g.slug, g.name, q.app_id::text AS steam_app_id,
                q.cents AS price_cents, l.alert_set_at
                ${matching(
                  quotes,
                  sql`${active} AND l.member_id = ${memberId} AND NOT EXISTS (
                    SELECT 1 FROM ${deliveries} d
                    WHERE d.member_id = l.member_id AND d.igdb_id = l.igdb_id
                      AND d.channel = ${channel} AND d.alert_set_at = l.alert_set_at
                  )`,
                )}
              ORDER BY l.igdb_id FOR SHARE OF g SKIP LOCKED
            ),
            inserted AS (
              INSERT INTO ${deliveries}
                (member_id, igdb_id, channel, alert_set_at, delivery_key, price_cents, claimed_at, lease_until)
              SELECT m.member_id, m.igdb_id, ${channel}, m.alert_set_at, ${deliveryKey}::uuid,
                m.price_cents, clock_timestamp(),
                clock_timestamp() + (${leaseMs}::double precision * interval '1 millisecond')
              FROM matched m
              ON CONFLICT (member_id, igdb_id, channel, alert_set_at) DO NOTHING
              RETURNING igdb_id
            )
            SELECT m.igdb_id AS "igdbId", m.slug, m.name, m.steam_app_id AS "steamAppId",
              m.price_cents AS "priceCents"
            FROM matched m JOIN inserted i ON i.igdb_id = m.igdb_id
            ORDER BY m.igdb_id`);
          if (claimed.length === 0) return null;
          return { deliveryKey, fired: claimed, recipient, reclaimed: false };
        }

        const rows = await tx.execute<Fired & { setAt: string }>(sql`
          SELECT l.igdb_id AS "igdbId", g.slug, g.name, q.app_id::text AS "steamAppId",
            q.cents AS "priceCents", l.alert_set_at::text AS "setAt"
            ${matching(
              quotes,
              sql`${active} AND l.member_id = ${memberId} AND NOT EXISTS (
                SELECT 1 FROM ${deliveries} d
                WHERE d.member_id = l.member_id AND d.igdb_id = l.igdb_id
                  AND d.channel = ${channel} AND d.alert_set_at = l.alert_set_at
              )`,
            )}
          ORDER BY l.igdb_id FOR SHARE OF g SKIP LOCKED`);
        if (rows.length === 0) return null;
        const pinnedRows = pinnedSetAt
          ? rows.filter((r) => pinnedSetAt.get(r.igdbId) === r.setAt)
          : rows;
        if (pinnedRows.length === 0) return null;
        const fired = pinnedRows.map(({ setAt: _, ...f }) => f);
        const keptIds = fit ? new Set(fit(copies(fired)).map((f) => f.igdbId)) : null;
        const chosen = keptIds ? pinnedRows.filter((r) => keptIds.has(r.igdbId)) : pinnedRows;
        if (chosen.length === 0) return null;

        const deliveryKey = crypto.randomUUID();
        const inserted = await tx.execute<{ igdbId: number }>(sql`
          INSERT INTO ${deliveries}
            (member_id, igdb_id, channel, alert_set_at, delivery_key, price_cents, claimed_at, lease_until)
          SELECT l.member_id, l.igdb_id, ${channel}, l.alert_set_at, ${deliveryKey}::uuid,
            s.cents, clock_timestamp(),
            clock_timestamp() + (${leaseMs}::double precision * interval '1 millisecond')
          FROM ${lists} l
          JOIN (VALUES ${sql.join(
            chosen.map(
              (r) => sql`(${r.igdbId}::integer, ${r.setAt}::timestamptz, ${r.priceCents}::integer)`,
            ),
            sql`, `,
          )}) AS s(igdb_id, set_at, cents)
            ON l.igdb_id = s.igdb_id AND l.alert_set_at = s.set_at
          WHERE l.member_id = ${memberId} AND ${active}
          ON CONFLICT (member_id, igdb_id, channel, alert_set_at) DO NOTHING
          RETURNING igdb_id AS "igdbId"`);
        if (inserted.length === 0) return null;
        const claimedIds = new Set(inserted.map((r) => r.igdbId));
        return {
          deliveryKey,
          fired: chosen.filter((r) => claimedIds.has(r.igdbId)).map(({ setAt: _, ...f }) => f),
          recipient,
          reclaimed: false,
        };
      }),
    );
  };

  const settle = async (
    deliveryKey: string,
    outcome: "consumed" | "release",
    usedIgdbIds?: number[],
  ): Promise<number> => {
    if (outcome === "release") {
      await redacted(() =>
        db.execute(sql`
          DELETE FROM ${deliveries}
          WHERE delivery_key = ${deliveryKey}::uuid AND channel = ${channel}`),
      );
      return 0;
    }
    const usedFilter =
      usedIgdbIds !== undefined
        ? usedIgdbIds.length === 0
          ? sql`AND false`
          : sql`AND c.igdb_id IN (${sql.join(
              usedIgdbIds.map((id) => sql`${id}::integer`),
              sql`, `,
            )})`
        : sql``;
    const cleared = await redacted(() =>
      db.execute<{ igdbId: number }>(sql`
        WITH claimed AS MATERIALIZED (
          SELECT member_id, igdb_id, alert_set_at
          FROM ${deliveries}
          WHERE delivery_key = ${deliveryKey}::uuid AND channel = ${channel}
          FOR UPDATE
        ),
        cleared AS (
          UPDATE ${lists} AS l
          SET ${sendColumn} = false,
              alert_below_cents = CASE WHEN l.${keepColumn} THEN l.alert_below_cents END,
              alert_set_at = CASE WHEN l.${keepColumn} THEN l.alert_set_at END
          FROM claimed c
          WHERE l.member_id = c.member_id
            AND l.igdb_id = c.igdb_id
            AND l.alert_set_at = c.alert_set_at
            AND l.${sendColumn}
            ${usedFilter}
          RETURNING l.igdb_id
        ),
        removed AS (
          DELETE FROM ${deliveries} d
          USING claimed c
          WHERE d.member_id = c.member_id
            AND d.igdb_id = c.igdb_id
            AND d.channel = ${channel}
            AND d.alert_set_at = c.alert_set_at
          RETURNING 1
        )
        SELECT igdb_id AS "igdbId" FROM cleared`),
    );
    return cleared.length;
  };

  return {
    dedupRetry: dedupWindowMs > 0,
    reconcile,
    claim,
    settle,

    async dueGames(limit: number): Promise<DueGame[]> {
      return redacted(() =>
        db.execute<DueGame>(sql`
        SELECT g.igdb_id AS "igdbId", g.slug, g.name, g.steam_app_id::text AS "steamAppId"
        FROM ${games} g
        WHERE ${published} AND g.steam_app_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM ${lists} l WHERE l.igdb_id = g.igdb_id AND ${active} AND ${notFenced})
        ORDER BY random() LIMIT ${limit}`),
      );
    },

    async dueMembers(quotes: Quote[], limit: number): Promise<string[]> {
      if (quotes.length === 0) return [];
      const rows = await redacted(() =>
        db.execute<{ memberId: string }>(sql`
        SELECT "memberId" FROM (SELECT DISTINCT l.member_id AS "memberId"
          ${matching(quotes, sql`${active} AND ${notFenced}`)}) m ORDER BY random() LIMIT ${limit}`),
      );
      return rows.map((r) => r.memberId);
    },

    /**
     * Claim, send outside any open DB transaction, then settle. No DB lock or
     * transaction is held across `send`. When `send` invokes `current()`, that
     * commits the durable claim row in `member_alert_deliveries` before the
     * external provider call; if the worker stops before settlement, the claim
     * row fences retries from sending a duplicate.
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
      await reconcile();
      const preview = await redacted(() =>
        db.transaction(async (tx) => {
          const [lock] = await tx.execute<{ got: boolean }>(sql`
            SELECT pg_try_advisory_xact_lock(hashtextextended(${`price-alert:${memberId}`}, 0)) AS got`);
          if (!lock?.got) return null;
          const [recipient] =
            channel === "email"
              ? await tx.execute<Recipient>(sql`
                SELECT id, address FROM ${memberAlertEmails}
                WHERE member_id = ${memberId} AND confirmed_at IS NOT NULL`)
              : [];
          if (channel === "email" && !recipient) return null;
          const rows = await tx.execute<Fired & { setAt: string }>(sql`
            SELECT l.igdb_id AS "igdbId", g.slug, g.name, q.app_id::text AS "steamAppId",
              q.cents AS "priceCents", l.alert_set_at::text AS "setAt"
              ${matching(quotes, sql`${active} AND l.member_id = ${memberId} AND ${notFenced}`)}
            ORDER BY l.igdb_id FOR SHARE OF g SKIP LOCKED`);
          if (rows.length === 0) return null;
          return {
            fired: rows.map(({ setAt: _, ...f }) => f),
            read: new Map(rows.map((r) => [r.igdbId, r.setAt])),
            recipient,
          };
        }),
      );
      if (!preview) return 0;

      const state: { claimed: ClaimedDelivery | null } = { claimed: null };
      const current = async () => {
        if (!state.claimed) {
          state.claimed = await claim(
            memberId,
            quotes,
            (live) => live.filter((f) => preview.read.has(f.igdbId)),
            preview.read,
          );
        }
        return state.claimed ? copies(state.claimed.fired) : [];
      };
      const sent = await redacted(() => send(copies(preview.fired), current, preview.recipient));
      const usedIds = sent ? [...new Set(sent.map((f) => f.igdbId))] : [];
      if (state.claimed) {
        if (usedIds.length === 0) {
          await settle(state.claimed.deliveryKey, "release");
          return null;
        }
        return settle(state.claimed.deliveryKey, "consumed", usedIds);
      }
      if (usedIds.length === 0) return null;
      const direct = await claim(memberId, quotes, (live) =>
        live.filter((f) => usedIds.includes(f.igdbId)),
      );
      if (!direct) return 0;
      return settle(direct.deliveryKey, "consumed", usedIds);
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
