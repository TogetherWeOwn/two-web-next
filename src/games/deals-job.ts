import postgres from "postgres";
import { databaseOptions, databaseUrl } from "../db/connection";
import type { JobsEnv } from "../env";
import { RECONCILE_CRON } from "../jobs/constants";
import { fetchStorePrices } from "./deal-feeds";
import { DEAL_STORES, type DealStore, recordStorePrices } from "./deal-prices";

export async function handleDealsScheduled(controller: ScheduledController, env: JobsEnv) {
  if (controller.cron !== RECONCILE_CRON || env.DEALS_HUB_ENABLED !== "true") return;
  const connection = databaseUrl(env) || env.HYPERDRIVE?.connectionString;
  if (!connection) throw new Error("Deals sync is missing DB configuration");
  const db = postgres(connection, databaseOptions);
  try {
    const stores = await db<{ store_key: DealStore }[]>`
      select store_key from store_affiliate_configs
      where enabled and store_key in ${db([...DEAL_STORES])}`;
    const observedAt = new Date(controller.scheduledTime);
    const outcomes = await Promise.allSettled(
      stores.map(async ({ store_key: store }) => {
        const prices = await fetchStorePrices(store, env, observedAt);
        await recordStorePrices(db, store, observedAt, prices);
      }),
    );
    const failed = stores.filter((_, index) => outcomes[index]?.status === "rejected");
    // Provider errors can include URLs and credentials. Report only the known store keys.
    if (failed.length)
      throw new Error(
        `Deals sync failed for ${failed.map(({ store_key }) => store_key).join(", ")}`,
      );
  } finally {
    await db.end({ timeout: 1 });
  }
}
