import { type SQL, sql } from "drizzle-orm";

export type SteamPopularity = {
  scope: "global";
  appId: number;
  players: {
    latest: number;
    checkedAt: string;
    peak24h: number | null;
    peak7d: number | null;
    peak30d: number;
    trend: { date: string; peak: number | null }[];
  } | null;
  reviews: { total: number; positive: number; checkedAt: string } | null;
};

const freshSteamReviewsAt = (at: SQL) =>
  sql`steam.reviews_fetched_at > ${at} - interval '24 hours'`;

export const freshSteamReviews = freshSteamReviewsAt(sql`statement_timestamp()`);

// FULL JOIN keeps a measured peak on the oldest partial UTC day without filling that day as a gap.
// Keep SQL comments out of this query: groupableRead rejects them, which costs a transaction.
export const steamPopularityAt = (at: SQL) => sql`(
  SELECT json_build_object('scope', 'global'::game_stat_scope, 'appId', app_id, 'reviews',
    CASE WHEN ${freshSteamReviewsAt(at)} THEN
      json_build_object('total', review_total, 'positive', review_positive, 'checkedAt', reviews_fetched_at)
    END, 'players', (
      WITH recent AS MATERIALIZED (
        SELECT observed_at, players FROM game_steam_player_samples
        WHERE app_id = steam.app_id AND observed_at BETWEEN ${at} - interval '30 days' AND ${at}
      ), peaks AS (
        SELECT (observed_at AT TIME ZONE 'UTC')::date AS date, max(players) AS peak
        FROM recent WHERE observed_at > ${at} - interval '7 days' GROUP BY 1
      )
      SELECT CASE WHEN max(observed_at) > ${at} - interval '26 hours' THEN json_build_object(
        'latest', (SELECT players FROM recent ORDER BY observed_at DESC LIMIT 1),
        'checkedAt', max(observed_at),
        'peak24h', max(players) FILTER (WHERE observed_at > ${at} - interval '24 hours'),
        'peak7d', max(players) FILTER (WHERE observed_at > ${at} - interval '7 days'),
        'peak30d', max(players),
        'trend', (
          SELECT json_agg(json_build_object('date', date, 'peak', peaks.peak) ORDER BY date)
          FROM (
            SELECT (${at} AT TIME ZONE 'UTC')::date - days_ago AS date
            FROM generate_series(0, 6) AS series(days_ago)
          ) AS days
          FULL JOIN peaks USING (date)
        )
      ) END FROM recent
    )
  ) FROM game_steam_apps steam WHERE app_id = game.steam_app_id
)`;

export const steamPopularity = steamPopularityAt(sql`statement_timestamp()`);
