import { eq, sql } from "drizzle-orm";
import { pgTable } from "drizzle-orm/pg-core";
import { alertRequestError, exceptionClass } from "../alerts";
import type { Db } from "../db/index";
import { memberReadDb } from "../db/member-reads";
import { declareMemberResult, keyedMemberRead } from "../member-reads";
import { profileColumns, profiles, users } from "../db/schema";
import { PROFILE_COPY } from "../islands/contracts-member-profile";
import { BotTerminalError } from "../jobs/types";
import { LeaderboardSyncPending, type LeaderboardPreferenceMirror } from "./leaderboard-preference";
import type { ProfileAttrs } from "./validation";

const profilesBeforeMirror = pgTable("profiles", profileColumns());

export type MemberView = {
  id: string;
  username: string;
  avatar: string | null;
  bio: string | null;
  games: string[];
  timezone: string | null;
  /** Absent in older seeds; read as opted in. */
  leaderboardOptOut?: boolean;
  joinedAt?: Date | null;
};

export type ProfileStore = {
  find: (id: string) => Promise<MemberView | null>;
  save: (id: string, attrs: ProfileAttrs) => Promise<void>;
};

export function createDbProfileStore(
  connection: Db,
  mirror?: LeaderboardPreferenceMirror,
  requestId?: string,
): ProfileStore {
  const db = memberReadDb(connection);
  return {
    async find(id) {
      const rows = await keyedMemberRead(() =>
        db
          .select({
            id: users.id,
            profileUserId: profiles.userId,
            username: users.username,
            avatar: users.avatar,
            bio: profiles.bio,
            games: profiles.games,
            timezone: profiles.timezone,
            leaderboardOptOut: profiles.leaderboardOptOut,
            joinedAt: users.createdAt,
          })
          .from(users)
          .leftJoin(profiles, eq(profiles.userId, users.id))
          .where(eq(users.id, id))
          .limit(1),
      );
      const r = rows[0];
      // No profile row yet reads as opted in; the save upserts the row.
      return r
        ? { ...r, games: r.games ?? [], leaderboardOptOut: r.leaderboardOptOut ?? false }
        : null;
    },
    async save(id, attrs) {
      // An absent switch preserves the stored choice: only a named value moves
      // the column, so older clients can never silently opt a member back in.
      const persist = (
        writer: Pick<Db, "insert">,
        intent?: typeof profiles.$inferSelect.leaderboardSync,
      ) => {
        const table = intent === undefined ? profilesBeforeMirror : profiles;
        const changes = {
          bio: attrs.bio,
          games: attrs.games,
          timezone: attrs.timezone,
          leaderboardOptOut: attrs.leaderboardOptOut,
          ...(intent === undefined ? {} : { leaderboardSync: intent }),
        };
        return writer
          .insert(table)
          .values({ userId: id, ...changes })
          .onConflictDoUpdate({
            target: table.userId,
            set: { ...changes, updatedAt: sql`now()` },
          });
      };
      const optedOut = attrs.leaderboardOptOut;
      if (!mirror || optedOut === undefined) {
        await persist(db);
        return;
      }

      const lockedPreference = async (tx: Pick<Db, "select">) => {
        const [row] = await tx
          .select({ optedOut: profiles.leaderboardOptOut, intent: profiles.leaderboardSync })
          .from(profiles)
          .where(eq(profiles.userId, id))
          .for("update");
        return row;
      };
      const intentFor = (
        optedOut: boolean,
        expiresAt = Date.now() + 120_000,
      ): NonNullable<typeof profiles.$inferSelect.leaderboardSync> => ({
        optedOut,
        key: crypto.randomUUID(),
        expiresAt,
      });
      const pending = await db.transaction(async (tx) => {
        // Establish a row to lock for first saves too. The Web default is opted in.
        await tx.insert(profiles).values({ userId: id }).onConflictDoNothing();
        const previous = await lockedPreference(tx);
        const changed = previous?.optedOut !== optedOut;
        const prior = previous?.intent;
        const intent =
          prior && prior.expiresAt > Date.now() ? prior : changed ? intentFor(optedOut) : null;
        await persist(tx, intent);
        return intent !== null;
      });
      if (!pending) return;

      let message: string = PROFILE_COPY.leaderboardSyncPending;
      try {
        // Settle the outstanding key first, then the newest Web choice if
        // it differs. Each next key commits before anything can send it.
        for (let attempt = 0; attempt < 2; attempt++) {
          const delivery = await db.transaction(async (tx) => {
            const row = await lockedPreference(tx);
            if (!row?.intent) return "confirmed";
            const intent = row.intent;
            if (intent.parked || intent.expiresAt <= Date.now()) return "parked";
            const storeIntent = (leaderboardSync: typeof profiles.$inferSelect.leaderboardSync) =>
              tx.update(profiles).set({ leaderboardSync }).where(eq(profiles.userId, id));
            try {
              await mirror(id, intent);
            } catch (error) {
              if (!(error instanceof BotTerminalError)) throw error;
              await storeIntent({ ...intent, parked: true });
              alertRequestError(error, { method: "PATCH", route: "profiles.save", requestId });
              return "parked";
            }
            const next =
              row.optedOut === intent.optedOut ? null : intentFor(row.optedOut, intent.expiresAt);
            await storeIntent(next);
            return next ? "pending" : "confirmed";
          });
          if (delivery === "confirmed") return;
          if (delivery === "parked") {
            message = PROFILE_COPY.leaderboardSyncDiscordRequired;
            break;
          }
        }
      } catch (error) {
        console.warn("Profile saved but leaderboard preference sync failed.", {
          exception: exceptionClass(error),
          request_id: requestId,
        });
      }
      throw new LeaderboardSyncPending(message);
    },
  };
}

/** Test double with the same contract. */
export function createMemoryProfileStore(
  seed: MemberView[] = [],
): ProfileStore & { rows: Map<string, MemberView> } {
  const rows = new Map(seed.map((m) => [m.id, m]));
  return {
    rows,
    async find(id) {
      const member = rows.get(id) ?? null;
      declareMemberResult(member ? [member.id] : []);
      return member;
    },
    async save(id, attrs) {
      // Mirror the Postgres upsert: a missing row is created, and an absent
      // switch preserves the stored choice.
      const m = rows.get(id);
      rows.set(id, {
        id,
        username: m?.username ?? id,
        avatar: m?.avatar ?? null,
        joinedAt: m?.joinedAt,
        bio: attrs.bio,
        games: attrs.games,
        timezone: attrs.timezone,
        leaderboardOptOut: attrs.leaderboardOptOut ?? m?.leaderboardOptOut ?? false,
      });
    },
  };
}
