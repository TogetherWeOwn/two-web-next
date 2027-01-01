import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNull,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { Db } from "./db/index";
import { memberReadDb } from "./db/member-reads";
import { profiles, users } from "./db/schema";
import { escapeLikeTerm, profileAvatarSrcset, profileJoinedMonth } from "./islands/contracts";
import { keyedMemberRead, nonSensitiveRead } from "./member-reads";

export const DIRECTORY_PAGE_SIZE = 20;
export const DIRECTORY_SEARCH_LIMIT = 80;
const NEWCOMER_LIMIT = 6;
const GAMES_SHOWN = 3;
const DAY_MS = 86_400_000;

export type DirectorySelection = { q: string; page: number };

export function parseDirectorySelection(params: URLSearchParams): DirectorySelection {
  const page = params.get("page") ?? "";
  const q = (params.get("q") ?? "")
    .normalize("NFKC")
    .replace(/\p{Cc}/gu, "")
    .trim();
  return {
    q: [...q].slice(0, DIRECTORY_SEARCH_LIMIT).join("").trimEnd(),
    page: /^[1-9]\d{0,3}$/.test(page) ? Number(page) : 1,
  };
}

const fields = {
  id: users.id,
  name: users.username,
  avatar: users.avatar,
  joinedAt: users.createdAt,
  profileUserId: profiles.userId,
  games: profiles.games,
};

/**
 * The member leaderboard's rule: current members nobody hides. `hidden` lists the members
 * the bot hides; the website's own flag is applied here. Both filter the query, so a hidden
 * member is on no page, in no search and not in the access log.
 */
const listed = (hidden: readonly string[], match?: SQL) =>
  and(
    eq(users.member, true),
    ne(users.username, ""),
    or(isNull(profiles.leaderboardOptOut), eq(profiles.leaderboardOptOut, false)),
    sql`${users.id} <> all(string_to_array(${hidden.join(",")}, ','))`,
    match,
  );

function dayText(joinedAt: Date, now: Date): string {
  const days = Math.floor(+now / DAY_MS) - Math.floor(+joinedAt / DAY_MS);
  if (days <= 0) return "Today";
  return days === 1 ? "Yesterday" : `${days} days ago`;
}

export async function readMembersDirectory(
  connection: Db,
  hidden: readonly string[],
  { q, page }: DirectorySelection,
  now = new Date(),
) {
  const db = memberReadDb(connection);
  const weekAgo = new Date(+now - 7 * DAY_MS);
  const select = () =>
    db.select(fields).from(users).leftJoin(profiles, eq(profiles.userId, users.id));
  // The search text is NFKC already, so a name in stylized letters matches as pasted or typed.
  const matching = listed(
    hidden,
    q ? ilike(sql`normalize(${users.username}, nfkc)`, `%${escapeLikeTerm(q)}%`) : undefined,
  );
  const [rows, [total], recent] = await Promise.all([
    keyedMemberRead(() =>
      select()
        .where(matching)
        .orderBy(sql`lower(${users.username})`, asc(users.id))
        .limit(DIRECTORY_PAGE_SIZE)
        .offset((page - 1) * DIRECTORY_PAGE_SIZE),
    ),
    // A count finds the next page. Reading one more row would log a person nobody was shown.
    nonSensitiveRead("directory-count", () =>
      db
        .select({ people: count() })
        .from(users)
        .leftJoin(profiles, eq(profiles.userId, users.id))
        .where(matching),
    ),
    q || page > 1
      ? []
      : keyedMemberRead(() =>
          select()
            .where(listed(hidden, gte(users.createdAt, weekAgo)))
            .orderBy(desc(users.createdAt), asc(users.id))
            .limit(NEWCOMER_LIMIT),
        ),
  ]);
  return {
    q,
    page,
    hasNext: (total?.people ?? 0) > page * DIRECTORY_PAGE_SIZE,
    members: rows.map((row) => ({
      id: row.id,
      name: row.name,
      avatar: profileAvatarSrcset(row.id, row.avatar),
      games: (row.games ?? []).slice(0, GAMES_SHOWN),
      joined: profileJoinedMonth(row.joinedAt),
      isNew: row.joinedAt >= weekAgo,
    })),
    newcomers: recent.map((row) => ({
      id: row.id,
      name: row.name,
      avatar: profileAvatarSrcset(row.id, row.avatar),
      day: dayText(row.joinedAt, now),
    })),
  };
}

/**
 * Confirm returned subjects remain eligible in the Web database at read completion,
 * without adding extra audit subjects.
 */
export async function confirmDirectoryVisible(
  connection: Db,
  ids: readonly string[],
): Promise<boolean> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return true;
  const db = memberReadDb(connection);
  const [row] = await nonSensitiveRead("directory-confirm-visible", () =>
    db
      .select({ visible: count() })
      .from(users)
      .leftJoin(profiles, eq(profiles.userId, users.id))
      .where(listed([], inArray(users.id, unique))),
  );
  return Number(row?.visible ?? 0) === unique.length;
}
