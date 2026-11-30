import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import type { Db } from "../db";
import { memberSteamGames, memberSteamLinkRequests, memberSteamLinks, users } from "../db/schema";
import { keyedMemberRead } from "../member-reads";
import { OAUTH_JOURNEY_TTL_SECONDS } from "../oauth-journeys";

export type SteamGame = { appId: number; playtimeMinutes: number };

const pending = memberSteamLinkRequests;
const links = memberSteamLinks;
const games = memberSteamGames;

function liveRequest(memberId: string, stateHash: string, claimed: boolean) {
  return and(
    eq(pending.memberId, memberId),
    eq(pending.stateHash, stateHash),
    eq(pending.claimed, claimed),
    sql`${pending.expiresAt} > clock_timestamp()`,
  );
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

// Serialize starts, callback completion and unlink per member. In particular,
// an unlink that wins this lock deletes any pending proof before it can link.
function lockMember(tx: Tx, memberId: string) {
  return tx.select({ id: users.id }).from(users).where(eq(users.id, memberId)).for("no key update");
}

export function steamStore(db: Db) {
  return {
    async profile(memberId: string) {
      const [row] = await keyedMemberRead(() =>
        db
          .select({
            memberId: links.memberId,
            syncOptIn: links.syncOptIn,
            lastSyncedAt: links.lastSyncedAt,
          })
          .from(links)
          .where(eq(links.memberId, memberId)),
      );
      return row
        ? { syncOptIn: row.syncOptIn, lastSyncedAt: row.lastSyncedAt?.toISOString() ?? null }
        : null;
    },
    async start(memberId: string, stateHash: string) {
      return db.transaction(async (tx) => {
        if (!(await lockMember(tx, memberId)).length) return false;
        const [link] = await tx
          .select({ id: links.memberId })
          .from(links)
          .where(eq(links.memberId, memberId));
        if (link) return false;
        const state = {
          stateHash,
          expiresAt: sql`clock_timestamp() + make_interval(secs => ${OAUTH_JOURNEY_TTL_SECONDS})`,
          claimed: false,
        };
        await tx
          .insert(pending)
          .values({ memberId, ...state })
          .onConflictDoUpdate({ target: pending.memberId, set: state });
        return true;
      });
    },
    async claim(memberId: string, stateHash: string) {
      const rows = await db
        .update(pending)
        .set({ claimed: true })
        .where(liveRequest(memberId, stateHash, false))
        .returning({ id: pending.memberId });
      return rows.length === 1;
    },
    async complete(memberId: string, stateHash: string, steamId64: string | null) {
      return db.transaction(async (tx) => {
        if (!(await lockMember(tx, memberId)).length) return false;
        const spent = await tx
          .delete(pending)
          .where(liveRequest(memberId, stateHash, true))
          .returning({ id: pending.memberId });
        if (!spent.length) return false;
        if (steamId64 === null) return true;
        const inserted = await tx
          .insert(links)
          .values({ memberId, steamId64 })
          .onConflictDoNothing()
          .returning({ id: links.memberId });
        return inserted.length === 1;
      });
    },
    async unlink(memberId: string) {
      await db.transaction(async (tx) => {
        if (!(await lockMember(tx, memberId)).length) return;
        await tx.delete(pending).where(eq(pending.memberId, memberId));
        await tx.delete(links).where(eq(links.memberId, memberId));
      });
    },
    async setConsent(memberId: string, syncOptIn: boolean) {
      return db.transaction(async (tx) => {
        const rows = await tx
          .update(links)
          .set(
            syncOptIn
              ? { syncOptIn }
              : { syncOptIn, syncToken: null, syncStartedAt: null, lastSyncedAt: null },
          )
          .where(eq(links.memberId, memberId))
          .returning({ id: links.memberId });
        if (!syncOptIn && rows.length) await tx.delete(games).where(eq(games.memberId, memberId));
        return rows.length === 1;
      });
    },
    async startSync(memberId: string, syncToken: string) {
      const [row] = await db
        .update(links)
        .set({ syncStartedAt: sql`clock_timestamp()`, syncToken })
        .where(
          and(
            eq(links.memberId, memberId),
            eq(links.syncOptIn, true),
            or(
              isNull(links.syncStartedAt),
              lt(links.syncStartedAt, sql`clock_timestamp() - interval '1 minute'`),
            ),
          ),
        )
        .returning({ steamId: links.steamId64 });
      return row?.steamId ?? null;
    },
    async finishSync(memberId: string, syncToken: string, library: SteamGame[]) {
      return db.transaction(async (tx) => {
        // Opt-out/unlink or a newer sync invalidates an in-flight response.
        const rows = await tx
          .update(links)
          .set({ syncToken: null, lastSyncedAt: sql`clock_timestamp()` })
          .where(
            and(
              eq(links.memberId, memberId),
              eq(links.syncOptIn, true),
              eq(links.syncToken, syncToken),
            ),
          )
          .returning({ id: links.memberId });
        if (!rows.length) return false;
        await tx.delete(games).where(eq(games.memberId, memberId));
        for (let offset = 0; offset < library.length; offset += 1_000) {
          await tx
            .insert(games)
            .values(library.slice(offset, offset + 1_000).map((game) => ({ memberId, ...game })));
        }
        return true;
      });
    },
  };
}
