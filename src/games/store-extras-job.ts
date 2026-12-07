import postgres from "postgres";
import {
  databaseOptions,
  databaseUrl,
  PER_REQUEST_STATEMENT_TIMEOUT_LOCAL,
} from "../db/connection";
import type { JobsEnv } from "../env";
import { RECONCILE_CRON } from "../jobs/constants";
import { blockSteamCalls, steamBlockedSeconds, takeSteamCalls } from "./steam-popularity-job";
import {
  gameExtrasEnabled,
  RateLimitedError,
  refreshSteamStoreExtras,
  SteamStoreGateError,
} from "./store-extras";

// Each app costs at most two Steam store calls: appdetails and the Deck report.
// 30 apps every ten minutes is at most 360 calls an hour from the shared budget,
// and it refreshes about 4,300 apps a day against the 24-hour TTL.
export const STORE_APPS_PER_RUN = 30;
const CALLS_PER_APP = 2;
const STORE_INTERVAL_MS = 1_000;
const RUN_WINDOW_MS = 4 * 60_000;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type RunStatus =
  | "failed"
  | "no_due_work"
  | "budget_denied"
  | "rate_limited"
  | "time_limit"
  | "completed";

function newSummary() {
  return {
    status: "failed" as RunStatus,
    due: 0,
    written: 0,
    lost_claim: 0,
    retryable_failure: 0,
    rate_limited: 0,
  };
}

/** Refreshes due Steam store rows for allowlisted games, one app at a time. */
export async function refreshDueSteamStoreExtras(
  sql: postgres.Sql,
  fetcher: typeof fetch = fetch,
  wait = pause,
  summary = newSummary(),
) {
  const { apps, status } = await sql.begin(async (tx) => {
    await tx.unsafe(PER_REQUEST_STATEMENT_TIMEOUT_LOCAL);
    const due = await tx<{ app_id: number }[]>`
      SELECT app.app_id::float8 AS app_id
      FROM (
        SELECT DISTINCT steam_app_id AS app_id FROM games
        WHERE allowlisted AND steam_app_id BETWEEN 1 AND 4294967295
      ) app
      LEFT JOIN game_steam_store_details cached USING (app_id)
      WHERE cached.refresh_after IS NULL OR cached.refresh_after <= now()
      ORDER BY cached.refresh_after NULLS FIRST, app.app_id
      LIMIT ${STORE_APPS_PER_RUN}`;
    summary.due = due.length;
    if (!due.length) return { apps: [], status: "no_due_work" } as const;
    if (await takeSteamCalls(tx, due.length * CALLS_PER_APP))
      return { apps: due, status: "completed" } as const;
    const blocked = await steamBlockedSeconds(tx);
    return { apps: [], status: blocked ? "rate_limited" : "budget_denied" } as const;
  });
  // A shared block also stops calls this run already reserved, including the Deck call.
  const gate = async () => {
    const seconds = await steamBlockedSeconds(sql).catch(() => {
      throw new SteamStoreGateError();
    });
    if (seconds) throw new RateLimitedError(seconds, false);
  };
  const started = Date.now();
  for (const [index, { app_id }] of apps.entries()) {
    if (Date.now() - started >= RUN_WINDOW_MS) {
      summary.status = "time_limit";
      return summary;
    }
    if (index) await wait(STORE_INTERVAL_MS);
    try {
      const outcome = await refreshSteamStoreExtras(sql, app_id, fetcher, gate);
      summary[outcome]++;
    } catch (error) {
      if (!(error instanceof RateLimitedError)) throw error;
      summary.rate_limited++;
      if (error.upstream) await blockSteamCalls(sql, error.retryAfterSeconds);
      summary.status = "rate_limited";
      return summary;
    }
  }
  summary.status = status;
  return summary;
}

export async function handleSteamStoreExtrasScheduled(
  controller: ScheduledController,
  env: JobsEnv,
) {
  if (controller.cron !== RECONCILE_CRON || !gameExtrasEnabled(env)) return;
  const started = Date.now();
  const summary = newSummary();
  try {
    const url = databaseUrl(env) || env.HYPERDRIVE?.connectionString;
    if (!url) throw new Error("Steam store refresh is missing DB configuration");
    const sql = postgres(url, databaseOptions);
    try {
      await refreshDueSteamStoreExtras(sql, fetch, pause, summary);
    } finally {
      await sql.end({ timeout: 1 });
    }
  } catch (error) {
    summary.status = "failed";
    throw error;
  } finally {
    console.info({
      event: "steam_store_refresh",
      ...summary,
      duration_ms: Math.max(0, Date.now() - started),
    });
  }
}
