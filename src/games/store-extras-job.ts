import postgres from "postgres";
import {
  databaseOptions,
  databaseUrl,
  PER_REQUEST_STATEMENT_TIMEOUT_LOCAL,
} from "../db/connection";
import type { JobsEnv } from "../env";
import { RECONCILE_CRON } from "../jobs/constants";
import { blockSteamCalls, steamBlockedSeconds, takeSteamCalls } from "./steam-popularity-job";
import { gameExtrasEnabled, RateLimitedError, refreshSteamStoreExtras } from "./store-extras";

// Each app costs at most two Steam store calls: appdetails and the Deck report.
// 30 apps every ten minutes is at most 360 calls an hour from the shared budget,
// and it refreshes about 4,300 apps a day against the 24-hour TTL.
export const STORE_APPS_PER_RUN = 30;
const CALLS_PER_APP = 2;
const STORE_INTERVAL_MS = 1_000;
const RUN_WINDOW_MS = 4 * 60_000;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Rechecks the shared block before every Steam call, so another job's 429 also
// stops calls this run already reserved, including the Deck call after appdetails.
const unblocked = (sql: postgres.Sql) => async () => {
  // A failed read counts as blocked: stop the batch and let the claim lapse.
  const seconds = await steamBlockedSeconds(sql).catch(() => 1);
  if (seconds) throw new RateLimitedError(seconds, false);
};

/** Refreshes due Steam store rows for allowlisted games, one app at a time. Returns the claimed count. */
export async function refreshDueSteamStoreExtras(
  sql: postgres.Sql,
  fetcher: typeof fetch = fetch,
  wait = pause,
) {
  const apps = await sql.begin(async (tx) => {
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
    return due.length && (await takeSteamCalls(tx, due.length * CALLS_PER_APP)) ? due : [];
  });
  const gate = unblocked(sql);
  const started = Date.now();
  let refreshed = 0;
  for (const [index, { app_id }] of apps.entries()) {
    if (Date.now() - started >= RUN_WINDOW_MS) break;
    if (index) await wait(STORE_INTERVAL_MS);
    try {
      if (await refreshSteamStoreExtras(sql, app_id, fetcher, gate)) refreshed++;
    } catch (error) {
      if (!(error instanceof RateLimitedError)) throw error;
      if (error.upstream) await blockSteamCalls(sql, error.retryAfterSeconds);
      break;
    }
  }
  return refreshed;
}

export async function handleSteamStoreExtrasScheduled(
  controller: ScheduledController,
  env: JobsEnv,
) {
  if (controller.cron !== RECONCILE_CRON || !gameExtrasEnabled(env)) return;
  const url = databaseUrl(env) || env.HYPERDRIVE?.connectionString;
  if (!url) throw new Error("Steam store refresh is missing DB configuration");
  const sql = postgres(url, databaseOptions);
  try {
    await refreshDueSteamStoreExtras(sql);
  } finally {
    await sql.end({ timeout: 1 });
  }
}
