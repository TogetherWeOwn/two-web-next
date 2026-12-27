import { sql } from "drizzle-orm";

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

export const freshSteamReviews = sql`steam.reviews_fetched_at > now() - interval '24 hours'`;

// FULL JOIN keeps a measured peak on the oldest partial UTC day without filling that day as a gap.
// Keep SQL comments out of this query: groupableRead rejects them, which costs a transaction.
export const steamPopularity = sql`(
  SELECT json_build_object('scope', 'global'::game_stat_scope, 'appId', app_id, 'reviews',
    CASE WHEN ${freshSteamReviews} THEN
      json_build_object('total', review_total, 'positive', review_positive, 'checkedAt', reviews_fetched_at)
    END, 'players', (
      WITH recent AS MATERIALIZED (
        SELECT observed_at, players FROM game_steam_player_samples
        WHERE app_id = steam.app_id AND observed_at BETWEEN now() - interval '30 days' AND now()
      ), peaks AS (
        SELECT (observed_at AT TIME ZONE 'UTC')::date AS date, max(players) AS peak
        FROM recent WHERE observed_at > now() - interval '7 days' GROUP BY 1
      )
      SELECT CASE WHEN max(observed_at) > now() - interval '26 hours' THEN json_build_object(
        'latest', (SELECT players FROM recent ORDER BY observed_at DESC LIMIT 1),
        'checkedAt', max(observed_at),
        'peak24h', max(players) FILTER (WHERE observed_at > now() - interval '24 hours'),
        'peak7d', max(players) FILTER (WHERE observed_at > now() - interval '7 days'),
        'peak30d', max(players),
        'trend', (
          SELECT json_agg(json_build_object('date', date, 'peak', peaks.peak) ORDER BY date)
          FROM (
            SELECT (now() AT TIME ZONE 'UTC')::date - days_ago AS date
            FROM generate_series(0, 6) AS series(days_ago)
          ) AS days
          FULL JOIN peaks USING (date)
        )
      ) END FROM recent
    )
  ) FROM game_steam_apps steam WHERE app_id = game.steam_app_id
)`;
