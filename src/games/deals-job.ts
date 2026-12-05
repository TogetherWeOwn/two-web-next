import postgres from "postgres";
import { databaseOptions, databaseUrl } from "../db/connection";
import type { JobsEnv } from "../env";
import { RECONCILE_CRON } from "../jobs/constants";
import { releaseFields } from "../release-tag";
import { fetchStorePrices } from "./deal-feeds";
import { DEAL_STORES, type DealStore, recordStorePrices } from "./deal-prices";

function logOutcome(record: Record<string, string | number | null>) {
  try {
    console.info(record);
  } catch {
    try {
      console.warn(record);
    } catch {
      // Keep telemetry sink failures out of cron control flow.
    }
  }
}

async function syncStore(db: postgres.Sql, store: DealStore, env: JobsEnv, observedAt: Date) {
  let fetched = 0;
  try {
    const prices = await fetchStorePrices(store, env, observedAt);
    fetched = prices.length;
    const committed = await recordStorePrices(db, store, observedAt, prices);
    return { store, outcome: committed > 0 ? "committed" : "empty", fetched, committed } as const;
  } catch {
    // Rejection details can include provider credentials or the SQL payload.
    return { store, outcome: "failed", fetched, committed: 0 } as const;
  }
}

export async function handleDealsScheduled(controller: ScheduledController, env: JobsEnv) {
  if (controller.cron !== RECONCILE_CRON || env.DEALS_HUB_ENABLED !== "true") return;
  const connection = databaseUrl(env) || env.HYPERDRIVE?.connectionString;
  if (!connection) throw new Error("Deals sync is missing DB configuration");
  const db = postgres(connection, databaseOptions);
  try {
    const configured = await db<{ store_key: string }[]>`
      select store_key from store_affiliate_configs
      where enabled and store_key in ${db([...DEAL_STORES])}`;
    const stores = DEAL_STORES.filter((store) => configured.some((row) => row.store_key === store));
    const observedAt = new Date(controller.scheduledTime);
    const results = await Promise.all(stores.map((store) => syncStore(db, store, env, observedAt)));
    const failed = results.filter(({ outcome }) => outcome === "failed");
    const committed = results.filter(({ outcome }) => outcome === "committed");
    let outcome = committed.length ? "committed" : "empty";
    if (failed.length) outcome = failed.length === stores.length ? "all_failed" : "partial_failure";

    const runId = crypto.randomUUID();
    for (const result of results) {
      logOutcome({ event: "deals.sync.store", run_id: runId, ...result });
    }
    logOutcome({
      event: "deals.sync.run",
      run_id: runId,
      scheduled_time: controller.scheduledTime,
      outcome,
      stores_configured: stores.length,
      stores_failed: failed.length,
      stores_committed: committed.length,
      fetched: results.reduce((total, result) => total + result.fetched, 0),
      committed: results.reduce((total, result) => total + result.committed, 0),
      ...releaseFields(env.CF_VERSION_METADATA),
    });

    if (failed.length)
      throw new Error(`Deals sync failed for ${failed.map(({ store }) => store).join(", ")}`);
  } finally {
    await db.end({ timeout: 1 });
  }
}
