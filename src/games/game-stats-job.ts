import postgres from "postgres";
import {
  databaseOptions,
  databaseUrl,
  PER_REQUEST_STATEMENT_TIMEOUT_LOCAL,
} from "../db/connection";
import type { JobsEnv } from "../env";
import { RECONCILE_CRON } from "../jobs/constants";

const MIN_PUBLIC_MEMBERS = 10;
const COUNT_INCREMENT = 5;

export async function refreshGameStats(sql: postgres.Sql) {
  return sql.begin(async (tx) => {
    await tx.unsafe(PER_REQUEST_STATEMENT_TIMEOUT_LOCAL);
    const result = await tx`
      WITH accounts AS (
        SELECT library.app_id, library.last_played_at, link.last_synced_at
        FROM member_steam_games library JOIN member_steam_links link USING (member_id)
        LEFT JOIN profiles ON profiles.user_id = library.member_id
        WHERE link.sync_opt_in AND link.profile_public
          AND link.last_synced_at >= now() - interval '48 hours'
          AND profiles.community_game_snapshots_opt_out IS NOT TRUE
      ), totals AS (
        SELECT game.igdb_id, game.steam_app_id, count(accounts.app_id) AS owned,
          count(*) FILTER (WHERE last_played_at BETWEEN date_trunc('month', now(), 'UTC') AND now()) AS played,
          least(now() + interval '15 minutes', min(last_synced_at) + interval '48 hours',
            (date_trunc('month', now() AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC') AS valid_until
        FROM games game
        LEFT JOIN accounts ON accounts.app_id = game.steam_app_id
        WHERE game.allowlisted AND game.steam_app_id IS NOT NULL
        GROUP BY game.igdb_id
      )
      INSERT INTO game_member_stats
        (igdb_id, scope, metric, value, source_app_id, observed_at, valid_until)
      SELECT igdb_id, 'community', metric,
        CASE WHEN count >= ${MIN_PUBLIC_MEMBERS} THEN count / ${COUNT_INCREMENT} * ${COUNT_INCREMENT} END,
        steam_app_id, now(), valid_until
      FROM totals CROSS JOIN LATERAL (VALUES
        ('owned', owned), ('played_this_month', played)
      ) stats(metric, count)
      ON CONFLICT (igdb_id, scope, metric) DO UPDATE SET value = excluded.value,
        source_app_id = excluded.source_app_id,
        observed_at = excluded.observed_at, valid_until = excluded.valid_until
      WHERE game_member_stats.observed_at < excluded.observed_at`;
    // The INSERT command tag includes updates but excludes conflicts skipped by WHERE.
    return (result.count ?? 0) > 0;
  });
}

export async function handleGameStatsScheduled(controller: ScheduledController, env: JobsEnv) {
  if (controller.cron !== RECONCILE_CRON || env.IGDB_GAMES_ENABLED !== "true") return;

  const started = performance.now();
  const runId = crypto.randomUUID();
  const scheduledTime = controller.scheduledTime;
  let outcome: "committed" | "empty" | "failed" = "failed";
  let failurePhase: "configuration" | "transaction" | "cleanup" | null = "configuration";
  try {
    const url = databaseUrl(env) || env.HYPERDRIVE?.connectionString;
    if (!url) throw new Error("Game stats sync is missing DB configuration");
    // The default notice handler logs whole notices, which can carry row values.
    const sql = postgres(url, { ...databaseOptions, onnotice: () => {} });
    failurePhase = "transaction";
    try {
      outcome = (await refreshGameStats(sql)) ? "committed" : "empty";
      failurePhase = "cleanup";
    } finally {
      await sql.end({ timeout: 1 });
    }
    failurePhase = null;
  } finally {
    try {
      const record = JSON.stringify({
        event: "game_stats.refresh",
        run_id: runId,
        scheduled_time_ms: Number.isSafeInteger(scheduledTime) ? scheduledTime : null,
        outcome,
        duration_ms: Math.round(performance.now() - started),
        failure_phase: failurePhase,
      });
      if (failurePhase === null) console.info(record);
      else console.warn(record);
    } catch {
      // Logging must preserve the refresh result or rejection.
    }
  }
}
