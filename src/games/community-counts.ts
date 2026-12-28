import { type SQL, sql } from "drizzle-orm";

export type GameCountMetric = "owned" | "played_this_month";
export type CommunityCounts = Partial<Record<GameCountMetric, number>>;

export const communityCountsAt = (at: SQL) => sql`(
  SELECT json_object_agg(metric, value / 5 * 5 ORDER BY metric) FROM game_member_stats
  WHERE igdb_id = game.igdb_id AND source_app_id = game.steam_app_id AND valid_until > ${at}
    AND scope = 'community' AND metric IN ('owned', 'played_this_month') AND value >= 10
)`;

export const communityCounts = communityCountsAt(sql`statement_timestamp()`);
