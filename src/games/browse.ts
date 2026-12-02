import { sql } from "drizzle-orm";
import type { Db } from "../db";
import { coverUrl } from "./catalog";
import { type CommunityCounts, communityCounts } from "./community-counts";

export const GAMES_INDEX_PAGE_SIZE = 24;
export const GAMES_INDEX_SORTS = ["popular", "release", "name"] as const;
export type GamesIndexSort = (typeof GAMES_INDEX_SORTS)[number];

// Popularity orders by the published, rounded count only, so ranks never
// reveal a count below the small-count threshold.
const orderBy = {
  popular: sql`(community->>'owned')::bigint DESC NULLS LAST, name, slug`,
  release: sql`release_date DESC NULLS LAST, name, slug`,
  name: sql`name, slug`,
} satisfies Record<GamesIndexSort, unknown>;

export async function listGamesIndex(
  db: Db,
  { sort, page, community }: { sort: GamesIndexSort; page: number; community: boolean },
) {
  const rows = await db.execute<{
    slug: string;
    name: string;
    cover_url: string | null;
    genres: string[];
    platforms: string[];
    release_date: string | null;
    community: CommunityCounts | null;
  }>(sql`
    SELECT slug, name, cover_url, genres, platforms, release_date::text, community
    FROM games game,
      LATERAL (SELECT ${community ? communityCounts : sql`NULL::json`} AS community) counts
    WHERE allowlisted AND fetched_at IS NOT NULL
    ORDER BY ${orderBy[sort]}
    LIMIT ${GAMES_INDEX_PAGE_SIZE + 1} OFFSET ${(page - 1) * GAMES_INDEX_PAGE_SIZE}`);
  return {
    games: rows.slice(0, GAMES_INDEX_PAGE_SIZE).map((row) => ({
      slug: row.slug,
      name: row.name,
      coverUrl: coverUrl(row.cover_url),
      genres: row.genres,
      platforms: row.platforms,
      releaseDate: row.release_date,
      community: community ? (row.community ?? null) : null,
    })),
    hasNext: rows.length > GAMES_INDEX_PAGE_SIZE,
  };
}
