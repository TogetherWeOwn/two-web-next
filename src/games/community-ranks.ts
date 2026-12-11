import postgres from "postgres";
import type { Db } from "../db";
import {
  databaseOptions,
  databaseUrl,
  PER_REQUEST_STATEMENT_TIMEOUT_LOCAL,
} from "../db/connection";
import type { JobsEnv } from "../env";
import { RECONCILE_CRON } from "../jobs/constants";
import { type GameRank, readGameRanks } from "./global-ranks";

// Community ranks count our own accounts, never public sources. Each rank orders
// rounded counts, and a game below the publication floor gets no rank.
export const COMMUNITY_RANK_SOURCES = {
  rank_community_most_wanted: {
    label: "Most wanted",
    source: "Together We Own wishlists",
  },
  rank_community_trending: {
    label: "Trending in the community",
    source: "Together We Own wishlists added in the last 7 days",
  },
  rank_community_owned: {
    label: "Owned by the community",
    source: "Together We Own linked Steam libraries",
  },
  rank_community_played_week: {
    label: "Played by the community this week",
    source: "Together We Own linked Steam libraries",
  },
} as const;

export type CommunityRank = GameRank<typeof COMMUNITY_RANK_SOURCES>;

const MIN_PUBLIC_MEMBERS = 10;
const COUNT_INCREMENT = 5;

// Hourly. Opted-out accounts and stale or private Steam libraries never count.
export async function refreshCommunityRanks(sql: postgres.Sql) {
  await sql.begin(async (tx) => {
    const [lock] = await tx<{ got: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(hashtextextended('game-community-ranks', 0)) AS got`;
    if (!lock?.got) return;
    await tx.unsafe(PER_REQUEST_STATEMENT_TIMEOUT_LOCAL);
    await tx`
      WITH fresh AS (
        SELECT 1 FROM game_member_stats WHERE scope = 'community'
          AND metric = 'rank_community_owned' AND observed_at > now() - interval '1 hour'
        LIMIT 1
      ), libraries AS (
        SELECT library.app_id, count(*) AS owned, min(link.last_synced_at) AS synced_at,
          count(*) FILTER (WHERE week.played) AS played,
          min(link.last_synced_at) FILTER (WHERE week.played) AS played_synced_at
        FROM member_steam_games library JOIN member_steam_links link USING (member_id)
        LEFT JOIN profiles ON profiles.user_id = library.member_id
        CROSS JOIN LATERAL (SELECT library.last_played_at
          BETWEEN now() - interval '7 days' AND now() AS played) week
        WHERE link.sync_opt_in AND link.profile_public
          AND link.last_synced_at >= now() - interval '48 hours'
          AND profiles.community_game_snapshots_opt_out IS NOT TRUE
        GROUP BY library.app_id
      ), wishlists AS (
        SELECT list.igdb_id, count(*) AS wanted,
          count(*) FILTER (WHERE list.added_at BETWEEN now() - interval '7 days' AND now()) AS trending
        FROM member_game_lists list
        LEFT JOIN profiles ON profiles.user_id = list.member_id
        WHERE list.list = 'wishlist' AND profiles.community_game_snapshots_opt_out IS NOT TRUE
        GROUP BY list.igdb_id
      ), metrics AS (
        SELECT game.igdb_id, metric, source_app_id, expires_at,
          CASE WHEN count >= ${MIN_PUBLIC_MEMBERS} THEN count / ${COUNT_INCREMENT} * ${COUNT_INCREMENT} END AS score
        FROM games game
        LEFT JOIN libraries ON libraries.app_id = game.steam_app_id
        LEFT JOIN wishlists ON wishlists.igdb_id = game.igdb_id
        CROSS JOIN LATERAL (VALUES
          ('rank_community_most_wanted', NULL::bigint, wishlists.wanted, NULL::timestamptz),
          ('rank_community_trending', NULL::bigint, wishlists.trending, NULL::timestamptz),
          ('rank_community_owned', game.steam_app_id, libraries.owned, libraries.synced_at + interval '48 hours'),
          ('rank_community_played_week', game.steam_app_id, libraries.played, libraries.played_synced_at + interval '48 hours')
        ) ranked(metric, source_app_id, count, expires_at)
        WHERE game.allowlisted AND NOT EXISTS (SELECT 1 FROM fresh)
      )
      INSERT INTO game_member_stats (igdb_id, scope, metric, value, source_app_id, observed_at, valid_until)
      SELECT igdb_id, 'community', metric, CASE WHEN score IS NOT NULL THEN
          rank() OVER (PARTITION BY metric, score IS NOT NULL ORDER BY score DESC) END,
        -- A Steam rank expires with the oldest library sync it counts.
        source_app_id, now(), least(now() + interval '2 hours', expires_at)
      FROM metrics
      ON CONFLICT (igdb_id, scope, metric) DO UPDATE SET value = excluded.value,
        source_app_id = excluded.source_app_id, observed_at = excluded.observed_at,
        valid_until = excluded.valid_until`;
  });
}

export async function handleCommunityRanksScheduled(controller: ScheduledController, env: JobsEnv) {
  if (controller.cron !== RECONCILE_CRON || env.GAME_RANKS_ENABLED !== "true") return;
  const url = databaseUrl(env) || env.HYPERDRIVE?.connectionString;
  if (!url) throw new Error("Community ranks sync is missing DB configuration");
  const sql = postgres(url, databaseOptions);
  try {
    await refreshCommunityRanks(sql);
  } finally {
    await sql.end({ timeout: 1 });
  }
}

// Callers publish these only where members can manage their opt-out.
export function readCommunityRanks(db: Db, igdbId: number): Promise<CommunityRank[]> {
  return readGameRanks(db, igdbId, "community", COMMUNITY_RANK_SOURCES);
}
