import { and, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "../db/index";
import { memberReadDb } from "../db/member-reads";
import { declareMemberResult, keyedMemberRead } from "../member-reads";
import { profiles, profileTableWithoutMirror, users } from "../db/schema";
import type { ProfileAttrs } from "./validation";

const profilesBeforeMirror = profileTableWithoutMirror();

export async function writeProfile(db: Pick<Db, "insert">, id: string, attrs: ProfileAttrs) {
  // An absent switch preserves the stored choice: only a named value moves
  // the column, so older clients can never silently opt a member back in.
  const changes = {
    bio: attrs.bio,
    games: attrs.games,
    timezone: attrs.timezone,
    leaderboardOptOut: attrs.leaderboardOptOut,
  };
  await db
    .insert(profilesBeforeMirror)
    .values({ userId: id, ...changes })
    .onConflictDoUpdate({
      target: profilesBeforeMirror.userId,
      set: { ...changes, updatedAt: sql`now()` },
    });
}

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
  findWithViewerGames?: (
    id: string,
    viewerId: string,
  ) => Promise<{ member: MemberView; viewerGames: string[] } | null>;
  save: (id: string, attrs: ProfileAttrs) => Promise<void>;
};

const memberFields = {
  id: users.id,
  profileUserId: profiles.userId,
  username: users.username,
  avatar: users.avatar,
  bio: profiles.bio,
  games: profiles.games,
  timezone: profiles.timezone,
  leaderboardOptOut: profiles.leaderboardOptOut,
  joinedAt: users.createdAt,
};
const viewerUser = alias(users, "viewer_user");
const viewerProfile = alias(profiles, "viewer_profile");

function memberView(
  row: Omit<MemberView, "games" | "leaderboardOptOut"> & {
    profileUserId: string | null;
    games: string[] | null;
    leaderboardOptOut: boolean | null;
  },
): MemberView {
  // No profile row yet reads as opted in; the save upserts the row.
  return { ...row, games: row.games ?? [], leaderboardOptOut: row.leaderboardOptOut ?? false };
}

export function createDbProfileStore(connection: Db): ProfileStore {
  const db = memberReadDb(connection);
  return {
    async find(id) {
      const [row] = await keyedMemberRead(() =>
        db
          .select(memberFields)
          .from(users)
          .leftJoin(profiles, eq(profiles.userId, users.id))
          .where(eq(users.id, id))
          .limit(1),
      );
      return row ? memberView(row) : null;
    },
    async findWithViewerGames(id, viewerId) {
      const [row] = await keyedMemberRead(() =>
        db
          .select({
            ...memberFields,
            viewerProfileId: viewerProfile.userId,
            viewerGames: viewerProfile.games,
          })
          .from(users)
          .leftJoin(profiles, eq(profiles.userId, users.id))
          // Profiles allow orphan rows. Require a viewer user just like find().
          .leftJoin(
            viewerUser,
            and(eq(viewerUser.id, viewerId), sql`${profiles.games} <> '[]'::jsonb`),
          )
          .leftJoin(viewerProfile, eq(viewerProfile.userId, viewerUser.id))
          .where(eq(users.id, id))
          .limit(1),
      );
      if (!row) return null;
      const { viewerProfileId: _viewerProfileId, viewerGames, ...member } = row;
      return { member: memberView(member), viewerGames: viewerGames ?? [] };
    },
    save: (id, attrs) => writeProfile(db, id, attrs),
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
