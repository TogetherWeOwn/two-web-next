import postgres from "postgres";
import {
  databaseOptions,
  databaseUrl,
  PER_REQUEST_STATEMENT_TIMEOUT_LOCAL,
} from "../db/connection";
import type { JobsEnv } from "../env";
import { durationSince } from "../http/request-observation";
import { RECONCILE_CRON } from "../jobs/constants";
import { releaseFields } from "../release-tag";
import {
  fetchSteamCurrentPlayers,
  fetchSteamReviewSummary,
  type PublicSteamResult,
  STEAM_CALLS_PER_UTC_HOUR,
} from "../steam/provider";

type Poll = "players" | "reviews";
const POLL_LIMIT = { players: 360, reviews: 60 };
const POLL_INTERVAL_MS = { players: 250, reviews: 2_000 };
const RUN_WINDOW_MS = 4 * 60_000;

type PollStop =
  | "no_due"
  | "budget_denied"
  | "provider_backoff"
  | "block_check_failed"
  | "run_window"
  | "complete";

type PollProgress = {
  claimed: number;
  attempted: number;
  unavailable: number;
  committed: number;
  stop: PollStop | null;
  failed: boolean;
  duration_ms: number;
};

const pollProgress = (): PollProgress => ({
  claimed: 0,
  attempted: 0,
  unavailable: 0,
  committed: 0,
  stop: null,
  failed: false,
  duration_ms: 0,
});

const runProgress = () => ({ players: pollProgress(), reviews: pollProgress(), pruned: 0 });

function runOutcome(progress: ReturnType<typeof runProgress>, failed: boolean) {
  const polls = [progress.players, progress.reviews];
  const committed = polls.some((poll) => poll.committed > 0);
  if (failed || polls.some((poll) => poll.unavailable > 0 || poll.stop === "block_check_failed")) {
    return committed ? "partial_failure" : "failed";
  }
  if (polls.some((poll) => poll.stop === "provider_backoff")) return "provider_backoff";
  if (committed) return "samples_committed";
  if (polls.some((poll) => poll.stop === "budget_denied")) return "budget_denied";
  if (polls.some((poll) => poll.stop === "run_window")) return "run_window";
  return polls.some((poll) => poll.claimed > 0) ? "no_change" : "no_work";
}

/** Reserves calls from the shared hourly Steam budget. False while Steam is blocked or the hour is spent. */
export async function takeSteamCalls(sql: postgres.Sql | postgres.TransactionSql, calls: number) {
  const [permit] = await sql`
    INSERT INTO steam_api_budget (hour, calls)
    VALUES (floor(extract(epoch from now()) / 3600)::int, ${calls})
    ON CONFLICT (id) DO UPDATE SET hour = excluded.hour,
      calls = CASE WHEN steam_api_budget.hour < excluded.hour
        THEN excluded.calls ELSE steam_api_budget.calls + excluded.calls END
    WHERE (steam_api_budget.blocked_until IS NULL OR steam_api_budget.blocked_until <= now())
      AND (steam_api_budget.hour < excluded.hour OR
        (steam_api_budget.hour = excluded.hour AND
         steam_api_budget.calls + excluded.calls <= ${STEAM_CALLS_PER_UTC_HOUR}))
    RETURNING id`;
  return permit !== undefined;
}

/** Seconds left on a shared Steam block, or 0. Budgeted callers check it before every call. */
export async function steamBlockedSeconds(sql: postgres.Sql | postgres.TransactionSql) {
  const [row] = await sql<{ seconds: number }[]>`
    SELECT ceil(extract(epoch from blocked_until - now()))::int AS seconds
    FROM steam_api_budget WHERE blocked_until > now()`;
  return row?.seconds ?? 0;
}

/** Blocks every budgeted Steam caller until a rate limit's retry time. */
export const blockSteamCalls = (sql: postgres.Sql, seconds: number) => sql`
  UPDATE steam_api_budget SET blocked_until =
    greatest(blocked_until, now() + ${seconds} * interval '1 second') WHERE id`;

async function claimApps(sql: postgres.Sql, poll: Poll) {
  const players = poll === "players";
  return sql.begin(async (tx) => {
    await tx.unsafe(PER_REQUEST_STATEMENT_TIMEOUT_LOCAL);
    const apps = await tx<{ app_id: number; tracked: boolean; steam_blocked: boolean }[]>`
      WITH catalog AS (
        SELECT game.steam_app_id AS app_id, max(views.views) AS views
        FROM games game LEFT JOIN game_page_views views USING (igdb_id)
        WHERE game.allowlisted AND game.steam_app_id IS NOT NULL GROUP BY game.steam_app_id
      ), tracked AS (
        SELECT app_id FROM catalog ORDER BY views DESC NULLS LAST, app_id LIMIT 1000
      )
      SELECT app.app_id::float8 AS app_id, tracked.app_id IS NOT NULL AS tracked,
        EXISTS (SELECT 1 FROM steam_api_budget WHERE blocked_until > now()) AS steam_blocked
      FROM game_steam_apps app JOIN catalog USING (app_id) LEFT JOIN tracked USING (app_id)
      WHERE CASE WHEN ${players} THEN app.next_players_at ELSE app.next_reviews_at END <= now()
      ORDER BY (${players} AND tracked.app_id IS NOT NULL) DESC,
        CASE WHEN ${players} THEN app.next_players_at ELSE app.next_reviews_at END, app.app_id
      LIMIT ${POLL_LIMIT[poll]} FOR UPDATE OF app SKIP LOCKED`;
    const [first] = apps;
    if (!first) return "no_due" as const;
    if (!(await takeSteamCalls(tx, apps.length))) {
      // Report only a block visible at selection time. The reservation still
      // decides admission, including a block set concurrently after selection.
      return first.steam_blocked ? ("provider_backoff" as const) : ("budget_denied" as const);
    }
    await tx`
      UPDATE game_steam_apps app SET
        next_players_at = CASE WHEN ${players} THEN now() + CASE WHEN claim.tracked
          THEN interval '30 minutes' ELSE interval '1 day' END ELSE app.next_players_at END,
        next_reviews_at = CASE WHEN ${players} THEN app.next_reviews_at
          ELSE now() + interval '23 hours 40 minutes' END
      FROM jsonb_to_recordset(${tx.json(apps.map(({ app_id, tracked }) => ({ app_id, tracked })))})
        AS claim(app_id bigint, tracked boolean)
      WHERE app.app_id = claim.app_id`;
    return apps;
  });
}

async function pollApps<T extends number | { total: number; positive: number }>(
  sql: postgres.Sql,
  poll: Poll,
  fetchSummary: (appId: number) => Promise<PublicSteamResult<T>>,
  progress: PollProgress,
) {
  const apps = await claimApps(sql, poll);
  if (typeof apps === "string") {
    progress.stop = apps;
    return [];
  }
  progress.claimed = apps.length;
  const started = Date.now();
  const results: { app_id: number; observed_at: string; value: T }[] = [];
  let processed = 0;
  for (const { app_id } of apps) {
    if (Date.now() - started >= RUN_WINDOW_MS) {
      progress.stop = "run_window";
      break;
    }
    // Stop reserved calls under another job's block; a failed read counts as blocked.
    const blocked = await steamBlockedSeconds(sql).catch(() => {
      progress.stop = "block_check_failed";
      return 1;
    });
    if (blocked) {
      progress.stop ??= "provider_backoff";
      break;
    }
    progress.attempted++;
    const result = await fetchSummary(app_id);
    if (result.kind === "rate-limited") {
      progress.stop = "provider_backoff";
      await blockSteamCalls(sql, result.retryAfterSeconds);
      break;
    }
    if (result.kind === "ok") {
      results.push({ app_id, observed_at: new Date().toISOString(), value: result.value });
    } else progress.unavailable++;
    processed++;
    if (processed < apps.length)
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS[poll]));
  }
  if (processed < apps.length) {
    const players = poll === "players";
    await sql`UPDATE game_steam_apps SET
      next_players_at = CASE WHEN ${players} THEN now() + interval '10 minutes' ELSE next_players_at END,
      next_reviews_at = CASE WHEN ${players} THEN next_reviews_at ELSE now() + interval '10 minutes' END
      WHERE app_id = ANY(${apps.slice(processed).map((app) => app.app_id)}::bigint[])`;
  } else progress.stop = "complete";
  return results;
}

export async function sampleSteamPopularity(
  sql: postgres.Sql,
  fetcher = fetch,
  progress = runProgress(),
) {
  await sql`INSERT INTO game_steam_apps (app_id)
    SELECT DISTINCT steam_app_id FROM games WHERE allowlisted AND steam_app_id IS NOT NULL
    ON CONFLICT DO NOTHING`;
  const players = async () => {
    const samples = await pollApps(
      sql,
      "players",
      (id) => fetchSteamCurrentPlayers(id, fetcher),
      progress.players,
    );
    if (!samples.length) return;
    const result = await sql`INSERT INTO game_steam_player_samples (app_id, observed_at, players)
      SELECT app_id, observed_at, value FROM jsonb_to_recordset(${sql.json(samples)})
        AS sample(app_id bigint, observed_at timestamptz, value integer) ON CONFLICT DO NOTHING`;
    progress.players.committed = result.count;
  };
  const reviews = async () => {
    const summaries = await pollApps(
      sql,
      "reviews",
      (id) => fetchSteamReviewSummary(id, fetcher),
      progress.reviews,
    );
    if (!summaries.length) return;
    const result = await sql`UPDATE game_steam_apps app SET
        review_total = (summary.value->>'total')::int, review_positive = (summary.value->>'positive')::int,
        reviews_fetched_at = summary.observed_at
      FROM jsonb_to_recordset(${sql.json(summaries)}) AS summary(app_id bigint, observed_at timestamptz, value jsonb)
      WHERE app.app_id = summary.app_id AND (app.reviews_fetched_at IS NULL OR app.reviews_fetched_at < summary.observed_at)`;
    progress.reviews.committed = result.count;
  };
  const timed = async (poll: Poll, work: () => Promise<void>) => {
    const started = performance.now();
    try {
      await work();
    } finally {
      progress[poll].duration_ms = durationSince(started);
    }
  };
  const [playerResult, reviewResult] = await Promise.allSettled([
    timed("players", players),
    timed("reviews", reviews),
  ]);
  const playerFailed = playerResult.status === "rejected";
  const reviewFailed = reviewResult.status === "rejected";
  progress.players.failed = playerFailed;
  progress.reviews.failed = reviewFailed;
  const prune = await sql`DELETE FROM game_steam_player_samples
    WHERE (app_id, observed_at) IN (
      SELECT app_id, observed_at FROM game_steam_player_samples
      WHERE observed_at < now() - interval '31 days' ORDER BY observed_at LIMIT 5000
    )`;
  progress.pruned = prune.count;
  if (playerFailed || reviewFailed) throw new Error("Steam popularity refresh failed");
}

export async function handleSteamPopularityScheduled(
  controller: ScheduledController,
  env: JobsEnv,
  invocationId: string,
) {
  if (controller.cron !== RECONCILE_CRON || env.IGDB_GAMES_ENABLED !== "true") return;
  const started = performance.now();
  const progress = runProgress();
  let failed = false;
  try {
    const url = databaseUrl(env) || env.HYPERDRIVE?.connectionString;
    if (!url) throw new Error("Steam popularity sync is missing DB configuration");
    const sql = postgres(url, databaseOptions);
    try {
      await sampleSteamPopularity(sql, fetch, progress);
    } finally {
      await sql.end({ timeout: 1 });
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    const outcome = runOutcome(progress, failed);
    const entry = {
      event: "steam_popularity",
      invocation_id: invocationId,
      scheduled_time_ms: controller.scheduledTime,
      outcome,
      duration_ms: durationSince(started),
      ...progress,
      ...releaseFields(env.CF_VERSION_METADATA),
    };
    if (outcome === "failed" || outcome === "partial_failure") console.warn(entry);
    else console.info(entry);
  }
}
