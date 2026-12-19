import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { alertScheduledFailing, type ScheduledFailingJob } from "../alerts";
import { createBotClient } from "../bot/client";
import type { Env, JobsEnv } from "../env";
import { databaseOptions, databaseUrl, installPerRequestStatementBound } from "../db/connection";
import * as adminSchema from "../db/admin-schema";
import * as schema from "../db/schema";
import { hourlyPriceAlerts } from "../games/alert-send";
import { setReleaseMetadata } from "../release-tag";
import { qaEnabled } from "../qa";
import { steamStore } from "../steam/store";
import { steamSyncEnabled, syncSteamDaily } from "../steam/sync";
import { PRUNE_CRON, RECONCILE_CRON } from "./constants";
import {
  PruneBatchCapError,
  ReconcilePartialFailureError,
  pruneModelTables,
  reconcileEvents,
  runScheduled,
  type ReconcilePreparation,
} from "./cron";
import { consume } from "./consumer";
import { trackingQueue } from "./ledger";
import { logPruneOutcome, type PruneOutcome } from "./observation";
import { pgPruneStores, pgQueueLedger, pgSingleFlight, pgUniqueLock } from "./postgres";
import { V12_EFFECTIVE_AT } from "./retention";
import type {
  BotClient,
  EventStore,
  QueueLedger,
  QueueMessage,
  TxClient,
  UniqueLock,
} from "./types";
import { syncLeaderboardHides } from "./leaderboard-hides";
import { dispatchSyncEvent } from "./sync-event";
import { pgEventStore } from "./events";

export function botClientFor(
  env: Pick<JobsEnv, "BOT_ENDPOINT_URL" | "BOT_KEY_ID" | "BOT_SHARED_SECRET">,
  fetchFn?: typeof fetch,
): BotClient {
  return createBotClient({
    url: env.BOT_ENDPOINT_URL,
    secret: env.BOT_SHARED_SECRET,
    keyId: env.BOT_KEY_ID,
    fetchFn,
  });
}

function sqlFor(
  env: Env & { HYPERDRIVE?: Hyperdrive },
  options: postgres.Options<{}> = databaseOptions,
) {
  const url = databaseUrl(env) || env.HYPERDRIVE?.connectionString;
  if (!url) throw new Error("no database configured (DATABASE_URL or DB/HYPERDRIVE)");
  return postgres(url, options);
}

async function successorSql<T>(
  env: JobsEnv,
  work: (sql: ReturnType<typeof sqlFor>) => Promise<T>,
): Promise<T> {
  const sql = sqlFor(env, {
    ...databaseOptions,
    connect_timeout: 2,
    connection: { statement_timeout: 5000 },
  });
  try {
    return await work(sql);
  } finally {
    await sql.end({ timeout: 1 }).catch(() => {});
  }
}

// waitUntil keeps settlement runnable after ACK/return, but cannot promise
// arbitrarily late transport results. Bound our extension to 30s; never delete
// a row merely because a send has not settled (it may already be accepted).
function successorLifetime(work: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      console.warn(
        "sync successor settlement lifetime expired; unsettled ledger rows remain tracked",
      );
      resolve();
    }, 30_000);
  });
  return Promise.race([
    work.then(
      () => {},
      () => {},
    ),
    timeout,
  ]).finally(() => clearTimeout(timer));
}

export async function enqueueSyncEvent(
  env: Env,
  message: Extract<QueueMessage, { kind: "sync-event" }>,
): Promise<boolean> {
  if (!env.SYNC_EVENT_QUEUE) throw new Error("SYNC_EVENT_QUEUE is not bound");
  const sql = sqlFor(env);
  try {
    return await dispatchSyncEvent(
      trackingQueue(env.SYNC_EVENT_QUEUE, pgQueueLedger(sql)),
      pgUniqueLock(sql),
      message.eventKey,
      message.idempotencyKey,
      undefined,
      message.requestId,
    );
  } finally {
    await sql.end({ timeout: 1 }).catch(() => {});
  }
}

export async function handleQueue(
  batch: MessageBatch<unknown>,
  env: JobsEnv,
  ctx?: ExecutionContext,
): Promise<void> {
  setReleaseMetadata(env.CF_VERSION_METADATA);
  const sql = sqlFor(env);
  // Promise.race bounds waiting, not SQL execution. Isolate all best-effort
  // ledger/lock traffic from the max:1 handler pool: a timed-out statement can
  // remain blocked without starving the next message's snapshot.
  const ledgerSql = sqlFor(env);
  const cleanupSql = sqlFor(env);
  try {
    const ledger = pgQueueLedger(ledgerSql);
    const successorLedger: QueueLedger = {
      ...ledger,
      enqueued: (job) => successorSql(env, (sql) => pgQueueLedger(sql).enqueued(job)),
      dequeued: (jobId) => successorSql(env, (sql) => pgQueueLedger(sql).dequeued(jobId)),
    };
    const successorLock: UniqueLock = {
      acquire: (key, ttl) => successorSql(env, (sql) => pgUniqueLock(sql).acquire(key, ttl)),
      release: (key, leaseToken) =>
        successorSql(env, (sql) => pgUniqueLock(sql).release(key, leaseToken)),
    };
    await consume(batch, {
      bot: botClientFor(env),
      events: pgEventStore(sql),
      lock: pgUniqueLock(cleanupSql),
      ledger,
      needsSync: pgEventStore(cleanupSql).needsSync,
      dispatchPending: (eventKey, signal) => {
        const late: Promise<unknown>[] = [];
        const work = dispatchSyncEvent(
          trackingQueue(env.SYNC_EVENT_QUEUE, successorLedger, undefined, signal),
          successorLock,
          eventKey,
          undefined,
          signal,
          undefined,
          (tail) => {
            late.push(tail);
          },
        );
        ctx?.waitUntil(
          successorLifetime(
            work
              .finally(() => Promise.allSettled(late))
              .then(
                () => {},
                () => {},
              ),
          ),
        );
        return work;
      },
      probeEnabled: qaEnabled(env.APP_URL, env.QA_AUTH_TOKEN),
    });
  } finally {
    await Promise.all([
      ledgerSql.end({ timeout: 1 }).catch(() => {}),
      cleanupSql.end({ timeout: 1 }).catch(() => {}),
    ]);
    await sql.end({ timeout: 1 }).catch(() => {});
  }
}

const SCHEDULED_JOB_FOR_CRON: Record<string, ScheduledFailingJob> = {
  [RECONCILE_CRON]: "events:reconcile",
  [PRUNE_CRON]: "model:prune",
};

export const RECONCILE_PREPARE_DB_TIMEOUT_MS = 5000;

export async function setReconcilePrepareTimeouts(client: TxClient | postgres.Sql): Promise<void> {
  await client`select set_config('lock_timeout', ${`${RECONCILE_PREPARE_DB_TIMEOUT_MS}ms`}, true), set_config('statement_timeout', ${`${RECONCILE_PREPARE_DB_TIMEOUT_MS}ms`}, true)`;
}

export function reconcileWriteTransaction(
  sql: postgres.Sql,
): (work: (events: EventStore) => Promise<ReconcilePreparation>) => Promise<ReconcilePreparation> {
  return (work) =>
    sql.begin(async (tx) => {
      await setReconcilePrepareTimeouts(tx);
      return work(pgEventStore(tx));
    });
}

export async function handleScheduled(
  controller: ScheduledController,
  env: JobsEnv,
): Promise<void> {
  setReleaseMetadata(env.CF_VERSION_METADATA);
  const startedAt = Date.now();
  const pruneStarted = controller.cron === PRUNE_CRON ? performance.now() : undefined;
  let pruneOutcome: PruneOutcome | undefined;
  let pruneDispatchCommittedWork = false;
  let runningSteam = false;
  let sql: ReturnType<typeof sqlFor> | undefined;
  let dispatchSql: ReturnType<typeof sqlFor> | undefined;
  try {
    sql = sqlFor(env);
    dispatchSql = sqlFor(env);
    const sqlClient: ReturnType<typeof sqlFor> = sql;
    const dispatchClient: ReturnType<typeof sqlFor> = dispatchSql;
    if (controller.cron === RECONCILE_CRON) {
      // First and on its own, so a failure here or in reconcile never stops the other.
      try {
        await syncLeaderboardHides(dispatchClient, env);
      } catch (err) {
        alertScheduledFailing("leaderboard:hides", err);
      }
    }
    let pruneCapped = false;
    let pruneFailures: { error: unknown }[] = [];
    let pruneHadWork = false;
    let reconcilePartialFailures = 0;
    const ran = await runScheduled(controller.cron, pgSingleFlight(sqlClient), {
      reconcile: async () => {
        const result = await reconcileEvents({
          events: pgEventStore(dispatchClient),
          writeTransaction: reconcileWriteTransaction(dispatchClient),
          queue: trackingQueue(env.SYNC_EVENT_QUEUE, pgQueueLedger(dispatchClient)),
          lock: pgUniqueLock(dispatchClient),
        });
        const failed = (result as { failed?: unknown }).failed;
        if (typeof failed === "number" && failed > 0) reconcilePartialFailures = failed;
        return result;
      },
      prune: async (db) => {
        const dispatchPruneStores = pgPruneStores(dispatchClient, {
          accountRetention: env.ACCOUNT_GAME_RETENTION_ENABLED === "true",
          reportCommittedWork: () => {
            pruneDispatchCommittedWork = true;
          },
        });
        const counts = await pruneModelTables(
          {
            ...pgPruneStores(db, { reviewRetention: env.GAME_REVIEWS_ENABLED === "true" }),
            jobUniqueLocks: dispatchPruneStores.jobUniqueLocks,
            memberGameLists: dispatchPruneStores.memberGameLists,
            memberAlertEmails: dispatchPruneStores.memberAlertEmails,
          },
          undefined,
          {
            v12EffectiveAt: V12_EFFECTIVE_AT,
            reportCap: (capped) => {
              pruneCapped = capped;
            },
            reportFailures: (failures) => {
              pruneFailures = [...failures];
            },
          },
        );
        pruneHadWork = Object.values(counts).some((count) => count > 0);
      },
    });
    if (pruneStarted !== undefined) {
      const committedWork = pruneHadWork || pruneDispatchCommittedWork;
      if (!ran) pruneOutcome = "skipped";
      else if (pruneFailures.length > 0) pruneOutcome = committedWork ? "partial" : "failed";
      else if (pruneCapped) pruneOutcome = "capped";
      else pruneOutcome = committedWork ? "completed" : "empty";
    }
    if (pruneFailures.length > 0) {
      try {
        alertScheduledFailing("model:prune", pruneFailures[0]!.error);
      } catch {}
    } else if (pruneCapped) {
      try {
        alertScheduledFailing("model:prune", new PruneBatchCapError());
      } catch {}
    }
    if (reconcilePartialFailures > 0) {
      try {
        alertScheduledFailing("events:reconcile", new ReconcilePartialFailureError());
      } catch {}
    }
    if (controller.cron === RECONCILE_CRON) {
      const bound = () =>
        drizzle(installPerRequestStatementBound(dispatchClient), {
          schema: { ...schema, ...adminSchema },
        });
      let db: ReturnType<typeof bound> | undefined;
      try {
        if (steamSyncEnabled(env) && env.STEAM_WEB_API_KEY) {
          runningSteam = true;
          db = bound();
          await syncSteamDaily(steamStore(db), env.STEAM_WEB_API_KEY);
        }
      } finally {
        await hourlyPriceAlerts(env, controller.scheduledTime, db ?? bound, startedAt);
      }
    }
  } catch (err) {
    pruneOutcome ??= pruneDispatchCommittedWork ? "partial" : "failed";
    if (runningSteam) throw new Error("Scheduled Steam sync failed");
    const job = SCHEDULED_JOB_FOR_CRON[controller.cron];
    if (job !== undefined) {
      try {
        alertScheduledFailing(job, err);
      } catch {}
    }
    throw err;
  } finally {
    if (pruneStarted !== undefined)
      logPruneOutcome(pruneOutcome ?? "failed", pruneStarted, env.CF_VERSION_METADATA);
    if (dispatchSql !== undefined) {
      await dispatchSql.end({ timeout: 1 }).catch(() => {});
    }
    if (sql !== undefined) {
      await sql.end({ timeout: 1 }).catch(() => {});
    }
  }
}
