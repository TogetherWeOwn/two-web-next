import postgres from "postgres";
import { closeClientOrThrow, databaseOptions, databaseUrl } from "../db/connection";
import type { JobsEnv } from "../env";
import { RECONCILE_CRON } from "../jobs/constants";
import { createIgdbClient } from "./igdb";
import { drainIgdbQueue, enqueueMissingGameDetails } from "./igdb-queue";

let igdbClient:
  | {
      id: string;
      secret: string;
      fetchBatch: ReturnType<typeof createIgdbClient>;
    }
  | undefined;

async function syncGameCatalog(env: JobsEnv) {
  if (env.IGDB_GAMES_ENABLED !== "true") return;
  const { TWITCH_CLIENT_ID: id, TWITCH_CLIENT_SECRET: secret } = env;
  if (!id || !secret) throw new Error("IGDB sync is missing Twitch configuration");
  if (igdbClient?.id !== id || igdbClient.secret !== secret)
    igdbClient = { id, secret, fetchBatch: createIgdbClient(id, secret) };
  const url = databaseUrl(env) || env.HYPERDRIVE?.connectionString;
  if (!url) throw new Error("IGDB sync is missing DB configuration");
  const sql = postgres(url, databaseOptions);
  try {
    await enqueueMissingGameDetails(sql);
    const { outcome, selected, hydrated, deferred } = await drainIgdbQueue(
      sql,
      igdbClient.fetchBatch,
    );
    const result = { event: "catalog.igdb.drain", outcome, selected, hydrated, deferred };
    if (outcome === "deferred_failure") console.warn(result);
    else console.info(result);
  } finally {
    await closeClientOrThrow(sql, 1);
  }
}

export async function handleIgdbScheduled(controller: ScheduledController, env: JobsEnv) {
  if (controller.cron === RECONCILE_CRON) await syncGameCatalog(env);
}
