import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { Db } from "../db";
import { games } from "../db/catalog-schema";
import {
  memberAlertEmails,
  memberGameLists,
  memberGameEditions as editions,
  memberSteamGames,
  memberSteamLinks,
  users,
} from "../db/schema";
import { keyedMemberRead } from "../member-reads";
import type { GdaClient } from "./gda";
import type { OfferSelection, SelectedOffer } from "./offer-selection";

export const GAME_LIST_KINDS = ["wishlist", "ignored"] as const;
export type GameListKind = (typeof GAME_LIST_KINDS)[number];
export const MAX_ACCOUNT_GAME_LIST_ROWS = 1_000;
export const MAX_OWNED_GAMES_READ = 500;

export type AccountGame = { igdbId: number; slug: string; name: string };
export type SavedEdition = AccountGame &
  Pick<SelectedOffer, "store" | "productId" | "region" | "edition" | "platform"> & {
    published: boolean;
  };
export type PriceAlert = { belowCents: number; email: boolean; discord: boolean };
export const MAX_ALERT_CENTS = 100_000;
export type OwnedGameList =
  | { complete: true; games: AccountGame[] }
  | { complete: false; shown: AccountGame[] };
export type AccountGameLists = Record<GameListKind | "hidden", AccountGame[]> & {
  owned: OwnedGameList;
  alerts: Record<string, PriceAlert>;
  unpriced: string[];
};

const lists = memberGameLists;
const published = and(eq(games.allowlisted, true), isNotNull(games.fetchedAt));
const state = { allowlisted: games.allowlisted, fetchedAt: games.fetchedAt };
const gameFields = { igdbId: games.igdbId, slug: games.slug, name: games.name };
type GameRow = { igdbId: number; slug: string; name: string | null };
const game = ({ igdbId, slug, name }: GameRow): AccountGame => ({
  igdbId,
  slug,
  name: name ?? slug,
});

export function isGameListKind(value: unknown): value is GameListKind {
  return GAME_LIST_KINDS.includes(value as GameListKind);
}

export function isPriceAlert(value: PriceAlert): boolean {
  const { belowCents: cents, email, discord } = value;
  return (
    Number.isSafeInteger(cents) && cents >= 0 && cents <= MAX_ALERT_CENTS && (email || discord)
  );
}

/** Whether Game Data API tracks the US Steam price of `appId`; unknown counts as no. */
export async function alertTracked(gda: GdaClient | null, appId: string | undefined) {
  if (!gda || !appId) return false;
  const result = await gda.steamPrices(appId, "us").catch(() => null);
  return result?.ok === true;
}

/**
 * Lists an alert game whose Steam app Game Data API does not track with the unpriced
 * games, so no alert it cannot deliver reads as active. A failed check keeps the lists.
 */
export async function withUntrackedUnpriced(
  lists: AccountGameLists,
  steamApps: ReadonlyMap<string, string>,
  gda: GdaClient | null,
): Promise<AccountGameLists> {
  if (!gda || steamApps.size === 0) return lists;
  const result = await gda.steamPricesBatch([...steamApps.values()], "us").catch(() => null);
  if (!result?.ok) return lists;
  const untracked = [...steamApps]
    .filter(([slug, appId]) => result.data.get(appId) === null && !lists.unpriced.includes(slug))
    .map(([slug]) => slug);
  return untracked.length ? { ...lists, unpriced: [...lists.unpriced, ...untracked] } : lists;
}

export function isIgdbId(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= 2_147_483_647;
}

function pruneHidden(memberId: string, slug?: string, from?: GameListKind) {
  const onList = from ? sql` AND l.list = ${from}` : sql``;
  const named = slug ? sql` OR (g.slug = ${slug}${onList})` : sql``;
  return sql`
  DELETE FROM ${lists} l USING ${games} g
  WHERE l.member_id = ${memberId} AND g.igdb_id = l.igdb_id
    AND (NOT (g.allowlisted AND g.fetched_at IS NOT NULL)${named})`;
}

export function accountGameLists(db: Db) {
  return {
    async readEditions(memberId: string): Promise<SavedEdition[]> {
      const rows = await keyedMemberRead(() =>
        db
          .select({
            memberId: editions.memberId,
            store: editions.store,
            productId: editions.productId,
            region: editions.region,
            edition: editions.edition,
            platform: editions.platform,
            ...gameFields,
            ...state,
          })
          .from(editions)
          .innerJoin(games, eq(games.igdbId, editions.igdbId))
          .where(eq(editions.memberId, memberId))
          .orderBy(desc(editions.addedAt))
          .limit(MAX_ACCOUNT_GAME_LIST_ROWS),
      );
      return rows.map(({ memberId: _, allowlisted, fetchedAt, ...row }) => ({
        ...row,
        name: row.name ?? row.slug,
        published: allowlisted && fetchedAt !== null,
      }));
    },

    async saveEdition(memberId: string, igdbId: number, offer: SelectedOffer) {
      if (offer.state === "not_listed") return false;
      const { store, productId, region, edition, platform } = offer;
      return db.transaction(async (tx) => {
        const [owner] = await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, memberId))
          .for("no key update");
        if (!owner) return false;
        const rows = await tx.execute(sql`
          WITH existing AS (
            SELECT 1 FROM ${editions}
            WHERE member_id = ${memberId} AND igdb_id = ${igdbId}
              AND store = ${store} AND product_id = ${productId} AND region = ${region}
          ), saved AS (
            INSERT INTO ${editions} (member_id, igdb_id, store, product_id, region, edition, platform)
            SELECT ${memberId}, g.igdb_id, ${store}, ${productId}, ${region}, ${edition}, ${platform}
            FROM ${games} g
            WHERE g.igdb_id = ${igdbId} AND g.allowlisted AND g.fetched_at IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM existing)
              AND (SELECT count(*) FROM ${editions} WHERE member_id = ${memberId}) < ${MAX_ACCOUNT_GAME_LIST_ROWS}
            RETURNING 1
          )
          SELECT * FROM saved UNION ALL SELECT * FROM existing`);
        return rows.length === 1;
      });
    },

    async removeEdition(memberId: string, slug: string, offer: Omit<OfferSelection, "gameId">) {
      await db
        .delete(editions)
        .where(
          and(
            eq(editions.memberId, memberId),
            eq(editions.store, offer.store),
            eq(editions.productId, offer.productId),
            eq(editions.region, offer.region),
            inArray(
              editions.igdbId,
              db.select({ id: games.igdbId }).from(games).where(eq(games.slug, slug)),
            ),
          ),
        );
    },

    async read(memberId: string): Promise<AccountGameLists> {
      const listed = await keyedMemberRead(() =>
        db
          .select({
            memberId: lists.memberId,
            list: lists.list,
            belowCents: lists.alertBelowCents,
            email: lists.alertEmail,
            discord: lists.alertDiscord,
            steamAppId: games.steamAppId,
            ...state,
            ...gameFields,
          })
          .from(lists)
          .innerJoin(games, eq(games.igdbId, lists.igdbId))
          .where(eq(lists.memberId, memberId))
          .orderBy(desc(lists.addedAt), games.igdbId)
          .limit(MAX_ACCOUNT_GAME_LIST_ROWS),
      );
      const ownedRows = await keyedMemberRead(() =>
        db
          .select({ memberId: memberSteamLinks.memberId, ...gameFields })
          .from(memberSteamLinks)
          .innerJoin(memberSteamGames, eq(memberSteamGames.memberId, memberSteamLinks.memberId))
          .innerJoin(games, eq(games.steamAppId, memberSteamGames.appId))
          .where(
            and(
              eq(memberSteamLinks.memberId, memberId),
              eq(memberSteamLinks.syncOptIn, true),
              published,
            ),
          )
          .orderBy(desc(memberSteamGames.playtimeMinutes), games.igdbId)
          .limit(MAX_OWNED_GAMES_READ + 1),
      );
      const owned: OwnedGameList =
        ownedRows.length > MAX_OWNED_GAMES_READ
          ? { complete: false, shown: ownedRows.slice(0, MAX_OWNED_GAMES_READ).map(game) }
          : { complete: true, games: ownedRows.map(game) };
      const shown = listed.filter((r) => r.allowlisted && r.fetchedAt !== null);
      const alerting = shown.some((r) => r.list === "wishlist" && r.belowCents !== null);
      const current = alerting
        ? await keyedMemberRead(() =>
            db
              .select({ memberId: lists.memberId, igdbId: lists.igdbId })
              .from(lists)
              .where(
                and(
                  eq(lists.memberId, memberId),
                  eq(lists.list, "wishlist"),
                  eq(lists.alertAddedAt, lists.addedAt),
                ),
              )
              .limit(MAX_ACCOUNT_GAME_LIST_ROWS),
          )
        : [];
      const active = new Set(current.map((row) => row.igdbId));
      return {
        wishlist: shown.filter((row) => row.list === "wishlist").map(game),
        ignored: shown.filter((row) => row.list === "ignored").map(game),
        owned,
        hidden: listed.filter((row) => !shown.includes(row)).map(game),
        unpriced: shown
          .filter((row) => row.list === "wishlist" && row.steamAppId === null)
          .map((row) => row.slug),
        alerts: Object.fromEntries(
          shown.flatMap(({ igdbId, slug, belowCents, email, discord }) =>
            belowCents !== null && active.has(igdbId)
              ? [[slug, { belowCents, email, discord }]]
              : [],
          ),
        ),
      };
    },

    /** Each published listed game's Steam app ID, by slug, for the slugs that have one. */
    async steamApps(memberId: string, slugs: string[]): Promise<Map<string, string>> {
      if (slugs.length === 0) return new Map();
      const rows = await keyedMemberRead(() =>
        db
          .select({ memberId: lists.memberId, slug: games.slug, appId: games.steamAppId })
          .from(lists)
          .innerJoin(games, eq(games.igdbId, lists.igdbId))
          .where(
            and(
              eq(lists.memberId, memberId),
              inArray(games.slug, slugs),
              published,
              isNotNull(games.steamAppId),
            ),
          ),
      );
      return new Map(rows.flatMap(({ slug, appId }) => (appId ? [[slug, String(appId)]] : [])));
    },

    async find(slug: string): Promise<number | null> {
      const [row] = await db
        .select({ igdbId: games.igdbId })
        .from(games)
        .where(and(eq(games.slug, slug), published));
      return row?.igdbId ?? null;
    },

    async set(memberId: string, igdbId: number, list: GameListKind): Promise<boolean> {
      if (!isIgdbId(igdbId) || !isGameListKind(list)) return false;
      return db.transaction(async (tx) => {
        const [owner] = await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, memberId))
          .for("no key update");
        if (!owner) return false;
        await tx.execute(sql`SAVEPOINT account_game_list_write`);
        const rows = await tx.execute(sql`
          WITH purged AS (${pruneHidden(memberId)} RETURNING l.igdb_id)
          INSERT INTO ${lists} (member_id, igdb_id, list)
          SELECT ${memberId}, g.igdb_id, ${list}
          FROM ${games} g
          WHERE g.igdb_id = ${igdbId} AND g.allowlisted AND g.fetched_at IS NOT NULL
            AND (
              EXISTS (SELECT 1 FROM ${lists} WHERE member_id = ${memberId} AND igdb_id = ${igdbId})
              OR (SELECT count(*) FROM ${lists} WHERE member_id = ${memberId})
                - (SELECT count(*) FROM purged) < ${MAX_ACCOUNT_GAME_LIST_ROWS}
            )
          ON CONFLICT (member_id, igdb_id)
            -- Saving the same list again keeps its date, so re-saves never count as new adds.
            -- Moving a game between lists drops its price alert, including one an
            -- older Worker left on an ignored row.
            DO UPDATE SET list = excluded.list, added_at = CASE
              WHEN ${lists}.list = excluded.list THEN ${lists}.added_at ELSE statement_timestamp() END,
              alert_below_cents = CASE
                WHEN ${lists}.list = excluded.list THEN ${lists}.alert_below_cents END,
              alert_email = ${lists}.list = excluded.list AND ${lists}.alert_email,
              alert_discord = ${lists}.list = excluded.list AND ${lists}.alert_discord,
              alert_set_at = CASE WHEN ${lists}.list = excluded.list THEN ${lists}.alert_set_at END,
              alert_added_at = CASE
                WHEN ${lists}.list = excluded.list THEN ${lists}.alert_added_at END
          RETURNING 1`);
        if (rows.length === 1) return true;
        await tx.execute(sql`ROLLBACK TO SAVEPOINT account_game_list_write`);
        return false;
      });
    },

    /**
     * Adds a game to the wishlist only if the member has no row for it. Any existing
     * entry, its list, date and alert stay as the member left them.
     */
    async add(memberId: string, igdbId: number): Promise<"added" | "kept" | "refused"> {
      if (!isIgdbId(igdbId)) return "refused";
      return db.transaction(async (tx) => {
        const [owner] = await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, memberId))
          .for("no key update");
        if (!owner) return "refused";
        await tx.execute(sql`SAVEPOINT account_game_list_add`);
        const rows = await tx.execute(sql`
          WITH purged AS (${pruneHidden(memberId)} RETURNING l.igdb_id)
          INSERT INTO ${lists} (member_id, igdb_id, list)
          SELECT ${memberId}, g.igdb_id, 'wishlist'
          FROM ${games} g
          WHERE g.igdb_id = ${igdbId} AND g.allowlisted AND g.fetched_at IS NOT NULL
            AND (SELECT count(*) FROM ${lists} WHERE member_id = ${memberId})
              - (SELECT count(*) FROM purged) < ${MAX_ACCOUNT_GAME_LIST_ROWS}
          ON CONFLICT (member_id, igdb_id) DO NOTHING
          RETURNING 1`);
        if (rows.length === 1) return "added";
        await tx.execute(sql`ROLLBACK TO SAVEPOINT account_game_list_add`);
        const [kept] = await tx
          .select({ list: lists.list })
          .from(lists)
          .where(and(eq(lists.memberId, memberId), eq(lists.igdbId, igdbId)));
        return kept ? "kept" : "refused";
      });
    },

    async setAlert(memberId: string, slug: string, alert: PriceAlert | null): Promise<boolean> {
      if (alert && !isPriceAlert(alert)) return false;
      return db.transaction(async (tx) => {
        await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, memberId))
          .for("no key update");
        if (alert?.email) {
          const [confirmed] = await tx
            .select({ memberId: memberAlertEmails.memberId })
            .from(memberAlertEmails)
            .where(
              and(
                eq(memberAlertEmails.memberId, memberId),
                isNotNull(memberAlertEmails.confirmedAt),
              ),
            )
            .for("share");
          if (!confirmed) return false;
        }
        await tx.execute(sql`SAVEPOINT account_game_alert_write`);
        await tx.execute(pruneHidden(memberId));
        const target = tx
          .select({ igdbId: games.igdbId })
          .from(games)
          .where(
            alert
              ? and(eq(games.slug, slug), published, isNotNull(games.steamAppId))
              : eq(games.slug, slug),
          );
        const rows = await tx
          .update(lists)
          .set({
            alertBelowCents: alert?.belowCents ?? null,
            alertEmail: alert?.email ?? false,
            alertDiscord: alert?.discord ?? false,
            alertSetAt: alert ? sql`clock_timestamp()` : null,
            alertAddedAt: alert ? lists.addedAt : null,
          })
          .where(
            and(
              eq(lists.memberId, memberId),
              alert ? eq(lists.list, "wishlist") : undefined,
              sql`${lists.igdbId} = (${target})`,
            ),
          )
          .returning({ memberId: lists.memberId });
        if (alert === null || rows.length === 1) return true;
        await tx.execute(sql`ROLLBACK TO SAVEPOINT account_game_alert_write`);
        return false;
      });
    },

    /** `from` is the list the member removed the game from. A game on the other list stays. */
    async remove(memberId: string, slug: string, from?: GameListKind): Promise<void> {
      await db.transaction(async (tx) => {
        await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, memberId))
          .for("no key update");
        await tx.execute(pruneHidden(memberId, slug, from));
      });
    },
  };
}
