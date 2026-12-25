import { eq, inArray } from "drizzle-orm";
import type { Db } from "../db/index";
import { memberReadDb } from "../db/member-reads";
import { profiles, users } from "../db/schema";
import { profileAvatarSrcset } from "../islands/contracts-member-profile";
import { keyedMemberRead } from "../member-reads";
import type { LiveRoom } from "./feed";

type Person = { name: string; avatarUrl?: string };
export type ShownRoom = Omit<LiveRoom, "nameableIds"> & { occupants: Person[] };

/**
 * Name the people in these rooms from their own site profiles. The bot already
 * left out everyone it knows is hidden. Someone without a profile, or whose own
 * profile hides them, is counted but not named either.
 */
export async function nameOccupants(db: Db | null, rooms: LiveRoom[]): Promise<ShownRoom[]> {
  const ids = rooms.flatMap((room) => room.nameableIds);
  const people = new Map<string, Person>();
  if (db && ids.length > 0) {
    const rows = await keyedMemberRead(() =>
      memberReadDb(db)
        .select({
          id: users.id,
          name: users.username,
          avatar: users.avatar,
          profileId: profiles.userId,
          hidden: profiles.leaderboardOptOut,
        })
        .from(users)
        .leftJoin(profiles, eq(profiles.userId, users.id))
        .where(inArray(users.id, ids)),
    );
    for (const { id, name, avatar, hidden } of rows) {
      const avatarUrl = profileAvatarSrcset(id, avatar)?.src;
      if (!hidden) people.set(id, { name, ...(avatarUrl && { avatarUrl }) });
    }
  }
  return rooms.map(({ nameableIds, ...room }) => ({
    ...room,
    occupants: nameableIds.flatMap((id) => people.get(id) ?? []),
  }));
}
