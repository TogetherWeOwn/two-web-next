import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import type { Db } from "../db";
import { games } from "../db/catalog-schema";
import {
  memberAlertEmails,
  memberGameLists,
  memberSteamGames,
  memberSteamLinks,
  users,
} from "../db/schema";
import { keyedMemberRead } from "../member-reads";

// A signed-in account's own game lists. This is private account data: it never
// feeds Global stats, and Community counts may only read it in aggregate.
export const GAME_LIST_KINDS = ["wishlist", "ignored"] as const;
export type GameListKind = (typeof GAME_LIST_KINDS)[number];
/** Wishlist plus ignore rows per account; bounds storage per member. */
export const MAX_ACCOUNT_GAME_LIST_ROWS = 1_000;
/** Owned catalog games shown per read; the Steam import itself stays bounded. */
export const MAX_OWNED_GAMES_READ = 500;

export type AccountGame = { igdbId: number; slug: string; name: string };
/** An opt-in price alert on a wishlist entry; USD cents, at least one channel. */
export type PriceAlert = { belowCents: number; email: boolean; discord: boolean };
/** Highest alert target accepted, in USD cents. */
export const MAX_ALERT_CENTS = 100_000;
/** Hidden entries are the owner's saved games that left the catalog; they can only be removed. */
export type AccountGameLists = Record<GameListKind | "owned" | "hidden", AccountGame[]> & {
  /** Alerts on shown wishlist entries, keyed by slug. */
  alerts: Record<string, PriceAlert>;
  /** Shown wishlist slugs without a Steam app: delivery never prices them. */
  unpriced: string[];
};

const lists = memberGameLists;
// The cache-state check guarantees a name once fetched_at is set.
const published = and(eq(games.allowlisted, true), isNotNull(games.fetchedAt));
// Plain columns: the member-read boundary refuses raw SQL fields.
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

export function isIgdbId(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= 2_147_483_647;
}

const pruneHidden = (memberId: string, slug?: string) => sql`
  DELETE FROM ${lists} l USING ${games} g
  WHERE l.member_id = ${memberId} AND g.igdb_id = l.igdb_id
    AND (NOT (g.allowlisted AND g.fetched_at IS NOT NULL)${slug ? sql` OR g.slug = ${slug}` : sql``})`;

export function accountGameLists(db: Db) {
  return {
    /** Each read projects the owner key so the member-read boundary can audit it. */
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
      // Owned comes only from the member's opted-in Steam import; an unlinked or
      // opted-out account has no rows here.
      const owned = await keyedMemberRead(() =>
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
          .limit(MAX_OWNED_GAMES_READ),
      );
      const shown = listed.filter((r) => r.allowlisted && r.fetchedAt !== null);
      // An alert set before the row's last list change is stale: an older
      // Worker may have moved the game without clearing it. Compare in SQL at
      // full precision, and only when the owner has an alert at all.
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
                  sql`${lists.alertSetAt} > ${lists.addedAt}`,
                ),
              )
              .limit(MAX_ACCOUNT_GAME_LIST_ROWS),
          )
        : [];
      const active = new Set(current.map((row) => row.igdbId));
      return {
        wishlist: shown.filter((row) => row.list === "wishlist").map(game),
        ignored: shown.filter((row) => row.list === "ignored").map(game),
        owned: owned.map(game),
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

    /** Resolve a published catalog game by slug; catalog rows hold no member data. */
    async find(slug: string): Promise<number | null> {
      const [row] = await db
        .select({ igdbId: games.igdbId })
        .from(games)
        .where(and(eq(games.slug, slug), published));
      return row?.igdbId ?? null;
    },

    /**
     * Put one published catalog game on a list or move it between lists. A game
     * sits on at most one list. Returns false when the game is not published or
     * a new row would pass the per-account cap; a refused write changes nothing.
     */
    async set(memberId: string, igdbId: number, list: GameListKind): Promise<boolean> {
      if (!isIgdbId(igdbId) || !isGameListKind(list)) return false;
      // Serialize writes per account so concurrent adds cannot pass the cap.
      // It waits on other users-row writes (roster refresh, Steam link), not FK checks.
      return db.transaction(async (tx) => {
        const [owner] = await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, memberId))
          .for("no key update");
        if (!owner) return false;
        // Purge hidden entries in the same statement, so the cap counts only
        // what survives the purge in one snapshot. A data-modifying CTE runs
        // even when the insert is refused, so the savepoint undoes it then.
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
              WHEN ${lists}.list = excluded.list THEN ${lists}.added_at ELSE now() END,
              alert_below_cents = CASE
                WHEN ${lists}.list = excluded.list THEN ${lists}.alert_below_cents END,
              alert_email = ${lists}.list = excluded.list AND ${lists}.alert_email,
              alert_discord = ${lists}.list = excluded.list AND ${lists}.alert_discord,
              alert_set_at = CASE WHEN ${lists}.list = excluded.list THEN ${lists}.alert_set_at END
          RETURNING 1`);
        if (rows.length === 1) return true;
        await tx.execute(sql`ROLLBACK TO SAVEPOINT account_game_list_write`);
        return false;
      });
    },

    /**
     * Set or clear the price alert on the owner's wishlist entry. Like other
     * saves, it first purges the owner's delisted entries, alerts included,
     * and a refused write changes nothing. Clearing always succeeds.
     */
    async setAlert(memberId: string, slug: string, alert: PriceAlert | null): Promise<boolean> {
      if (alert && !isPriceAlert(alert)) return false;
      return db.transaction(async (tx) => {
        await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, memberId))
          .for("no key update");
        if (alert?.email) {
          // Withdrawal deletes this row before it clears email alerts. Hold it
          // through the save so withdrawal either clears the save or wins first.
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
          // Delivery prices only Steam games, so an alert needs a current Steam app.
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
            // Wall-clock time after the lock, so it is never before added_at.
            alertSetAt: alert ? sql`clock_timestamp()` : null,
          })
          .where(
            and(
              eq(lists.memberId, memberId),
              // A clear also wipes alert fields an older Worker left on a moved row.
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

    /**
     * Remove the owner's entry for a slug, published or not, plus every hidden
     * (delisted) entry. It takes the account lock first, so the delete's
     * snapshot sees any save that committed while it waited.
     */
    async remove(memberId: string, slug: string): Promise<void> {
      await db.transaction(async (tx) => {
        await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, memberId))
          .for("no key update");
        await tx.execute(pruneHidden(memberId, slug));
      });
    },
  };
}
