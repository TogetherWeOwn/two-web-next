import { and, asc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import type { Db } from "../db";
import {
  memberSteamGames,
  memberSteamLinkRequests,
  memberSteamLinks,
  profiles,
  steamApiBudget,
  users,
} from "../db/schema";
import { keyedMemberRead } from "../member-reads";
import { OAUTH_JOURNEY_TTL_SECONDS } from "../oauth-journeys";

import {
  isSteamId64,
  MAX_STEAM_LIBRARY_SIZE,
  STEAM_CALLS_PER_UTC_HOUR,
  steamGame,
  type SteamGame,
} from "./provider";

const pending = memberSteamLinkRequests;
const links = memberSteamLinks;
const games = memberSteamGames;
const budget = steamApiBudget;
const currentHour = sql`floor(extract(epoch from statement_timestamp()) / 3600)::integer`;
const dayStart = sql`date_trunc('day', statement_timestamp(), 'UTC')`;
const currentMember = sql`EXISTS (SELECT 1 FROM ${users} WHERE ${users.id} = ${links.memberId} AND ${users.member})`;
const dailyDue = or(isNull(links.syncStartedAt), lt(links.syncStartedAt, dayStart));
const quotaExhausted = new Error("Steam Web API quota or backoff");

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

async function claimSync(db: Db, memberId: string, token: string, daily: boolean) {
  try {
    return await db.transaction(async (tx) => {
      const [link] = await tx
        .update(links)
        .set({ syncStartedAt: sql`clock_timestamp()`, syncToken: token })
        .where(
          and(
            eq(links.memberId, memberId),
            eq(links.syncOptIn, true),
            currentMember,
            or(
              isNull(links.syncStartedAt),
              lt(links.syncStartedAt, sql`clock_timestamp() - interval '1 minute'`),
            ),
            daily ? dailyDue : undefined,
          ),
        )
        .returning({ steamId: links.steamId64 });
      if (!link) return { kind: "skipped" } as const;

      const [permit] = await tx
        .insert(budget)
        .values({ hour: currentHour, calls: 1 })
        .onConflictDoUpdate({
          target: budget.id,
          set: {
            hour: currentHour,
            calls: sql`CASE WHEN ${budget.hour} < ${currentHour} THEN 1 ELSE ${budget.calls} + 1 END`,
          },
          setWhere: sql`(${budget.blockedUntil} IS NULL OR ${budget.blockedUntil} <= clock_timestamp())
            AND (${budget.hour} < ${currentHour} OR (${budget.hour} = ${currentHour} AND ${budget.calls} < ${STEAM_CALLS_PER_UTC_HOUR}))`,
        })
        .returning({ id: budget.id });
      // Roll back the per-member lease if the shared budget refuses the call.
      if (!permit) throw quotaExhausted;
      return { kind: "claimed", steamId: link.steamId } as const;
    });
  } catch (error) {
    if (error === quotaExhausted) return { kind: "rate-limited" } as const;
    throw error;
  }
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
            // The member-read contract needs each joined table's owner key.
            profileUserId: profiles.userId,
            communitySnapshotsOptOut: profiles.communityGameSnapshotsOptOut,
          })
          .from(links)
          .leftJoin(profiles, eq(profiles.userId, links.memberId))
          .where(eq(links.memberId, memberId)),
      );
      return row
        ? {
            syncOptIn: row.syncOptIn,
            lastSyncedAt: row.lastSyncedAt?.toISOString() ?? null,
            communitySnapshotsOptOut: row.communitySnapshotsOptOut ?? false,
          }
        : null;
    },
    // Members without a Steam link still count through their wishlists.
    async communitySnapshotsOptOut(memberId: string) {
      const [row] = await keyedMemberRead(() =>
        db
          .select({
            profileUserId: profiles.userId,
            optOut: profiles.communityGameSnapshotsOptOut,
          })
          .from(profiles)
          .where(eq(profiles.userId, memberId)),
      );
      return row?.optOut ?? false;
    },
    async setCommunitySnapshotsOptOut(memberId: string, optOut: boolean) {
      const preference = { communityGameSnapshotsOptOut: optOut };
      await db
        .insert(profiles)
        .values({ userId: memberId, ...preference })
        .onConflictDoUpdate({ target: profiles.userId, set: preference });
    },
    async start(memberId: string, stateHash: string) {
      // Clear a bounded batch before taking the member lock.
      const expired = db
        .select({ id: pending.memberId })
        .from(pending)
        .where(sql`${pending.expiresAt} <= clock_timestamp()`)
        .orderBy(pending.memberId)
        .limit(100)
        .for("update", { skipLocked: true });
      await db.delete(pending).where(inArray(pending.memberId, expired));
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
        if (!isSteamId64(steamId64)) return false;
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
              : {
                  syncOptIn,
                  profilePublic: null,
                  syncToken: null,
                  syncStartedAt: null,
                  lastSyncedAt: null,
                },
          )
          .where(eq(links.memberId, memberId))
          .returning({ id: links.memberId });
        if (!syncOptIn && rows.length) await tx.delete(games).where(eq(games.memberId, memberId));
        return rows.length === 1;
      });
    },
    async startSync(memberId: string, syncToken: string) {
      const claim = await claimSync(db, memberId, syncToken, false);
      return claim.kind === "claimed" ? claim.steamId : null;
    },
    claimSync: (memberId: string, token: string, daily: boolean) =>
      claimSync(db, memberId, token, daily),
    async dueForSync(limit: number) {
      return db
        .select({ memberId: links.memberId })
        .from(links)
        .innerJoin(users, eq(users.id, links.memberId))
        .where(and(eq(links.syncOptIn, true), eq(users.member, true), dailyDue))
        .orderBy(sql`${links.syncStartedAt} ASC NULLS FIRST`, asc(links.memberId))
        .limit(limit);
    },
    async backOff(retryAfterSeconds: number) {
      await db
        .update(budget)
        .set({
          blockedUntil: sql`greatest(${budget.blockedUntil}, clock_timestamp() + make_interval(secs => ${retryAfterSeconds}))`,
        })
        .where(eq(budget.id, true));
    },
    async finishSync(memberId: string, syncToken: string, library: SteamGame[]) {
      if (
        library.length > MAX_STEAM_LIBRARY_SIZE ||
        new Set(library.map(({ appId }) => appId)).size !== library.length ||
        library.some(({ appId, playtimeMinutes }) => !steamGame(appId, playtimeMinutes))
      )
        return false;
      return db.transaction(async (tx) => {
        // Opt-out/unlink or a newer sync invalidates an in-flight response.
        const rows = await tx
          .update(links)
          .set({
            profilePublic: library.length > 0 ? true : null,
            syncToken: null,
            lastSyncedAt: sql`clock_timestamp()`,
          })
          .where(
            and(
              eq(links.memberId, memberId),
              eq(links.syncOptIn, true),
              eq(links.syncToken, syncToken),
              currentMember,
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
