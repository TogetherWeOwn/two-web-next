import { alertScheduledFailing, exceptionClass } from "../alerts";
import {
  AGENT_EVENT_AUDIT_RETENTION_DAYS,
  BOARD_VIEW_LOG_RETENTION_DAYS,
  EVENT_SEARCH_LOG_RETENTION_DAYS,
  IDEMPOTENCY_KEY_RETENTION_DAYS,
  MEMBER_ACCESS_LOG_RETENTION_DAYS,
  PRUNE_CRON,
  PRUNE_DELETE_BATCH_SIZE,
  PRUNE_DELETE_MAX_BATCHES,
  RECONCILE_CRON,
  RECONCILE_REDISPATCH_PAGE_SIZE,
  SYNC_EVENT,
} from "./constants";
import {
  ACCOUNT_GAME_RETENTION_MONTHS,
  GAME_REVIEW_RETENTION_MONTHS,
  joinAttemptPruneCutoff,
  subtractUtcMonths,
  v12PruneCutoff,
} from "./retention";
import { dispatchSyncEvent } from "./sync-event";
import type {
  EventStore,
  PruneIsolation,
  PruneStores,
  ReviewPruneTable,
  StaleEventKeysPage,
  TxClient,
  UniqueLock,
} from "./types";

/**
 * Advisory-lock runner: re-expresses onOneServer + withoutOverlapping.
 * Returns false when skipped. The body receives the reserved transaction
 * client for transaction-local queries: the pool is `max: 1`, so a body
 * query on the outer pool waits for the connection the flight itself holds.
 * Dispatch side effects that must commit before an external queue send use
 * an independent client, never this transaction or its outer pool.
 */
export type SingleFlight = (name: string, fn: (db: TxClient) => Promise<void>) => Promise<boolean>;

export type ReconcilePreparation = {
  closed: number;
  materialized: number;
  stale: string[] | StaleEventKeysPage;
};

/**
 * Ports events:reconcile: close finished, materialise series, re-dispatch stale. Close first so the
 * sync pass cannot resurrect an ended event; materialise before the sync pass so a new occurrence is
 * picked up in the same run (new occurrences are drafts, which the stale query never returns).
 * Each pass redispatches at most one RECONCILE_REDISPATCH_PAGE_SIZE page in
 * the store's order; deferred leftovers stay stale for the next pass.
 * `resynced` counts only transport-accepted dispatches; unique-lock
 * absorptions report as `absorbed`. One throwing key counts as `failed` and
 * never starves the rest of the pass.
 */
export async function reconcileEvents(deps: {
  events: EventStore;
  queue: { send(b: unknown, o?: { delaySeconds?: number }): Promise<unknown> };
  lock: UniqueLock;
  now?: () => Date;
  writeTransaction?: (
    work: (events: EventStore) => Promise<ReconcilePreparation>,
  ) => Promise<ReconcilePreparation>;
}): Promise<{
  closed: number;
  materialized: number;
  resynced: number;
  absorbed: number;
  failed: number;
  deferred: number;
}> {
  const prepare = async (events: EventStore): Promise<ReconcilePreparation> => ({
    closed: await events.closeFinished((deps.now ?? (() => new Date()))()),
    materialized: await events.materializeSeries(),
    stale: await events.staleEventKeys(
      RECONCILE_REDISPATCH_PAGE_SIZE,
      (deps.now ?? (() => new Date()))(),
    ),
  });
  const { closed, materialized, stale } = await (deps.writeTransaction
    ? deps.writeTransaction(prepare)
    : prepare(deps.events));
  const ownPage = Object.hasOwn(stale, "keys")
    ? (stale as unknown as StaleEventKeysPage)
    : undefined;
  const keys = [...(ownPage?.keys ?? (stale as unknown as string[]))];
  const deferred = Array.isArray(stale)
    ? ((stale as unknown as Partial<StaleEventKeysPage>).deferred ?? 0)
    : stale.deferred;
  let resynced = 0;
  let absorbed = 0;
  let failed = 0;
  let firstError: unknown;
  for (const key of keys) {
    try {
      const pending = await deps.events.pendingSync(key);
      if (
        pending &&
        (pending.requestAttempts >= SYNC_EVENT.tries ||
          !pending.nextAttemptAt ||
          pending.nextAttemptAt > (deps.now ?? (() => new Date()))())
      )
        continue;
      const accepted = await dispatchSyncEvent(deps.queue, deps.lock, key, pending?.idempotencyKey);
      if (accepted) resynced++;
      else absorbed++;
    } catch (err) {
      failed++;
      firstError ??= err;
      console.warn("Event reconcile key failed.", { key, error_class: exceptionClass(err) });
    }
  }
  if (failed > 1 && resynced + absorbed === 0) throw firstError;
  if (
    closed > 0 ||
    materialized > 0 ||
    resynced > 0 ||
    absorbed > 0 ||
    failed > 0 ||
    deferred > 0
  ) {
    console.info("Event reconcile pass completed.", {
      closed,
      materialized,
      resynced,
      absorbed,
      failed,
      deferred,
    });
  }
  return { closed, materialized, resynced, absorbed, failed, deferred };
}

type OptionalPruneTable = ReviewPruneTable | "memberGameLists" | "memberAlertEmails";

export type PruneCounts = Partial<Record<OptionalPruneTable, number>> & {
  agentEventAudits: number;
  accessLog: number;
  joinAttempts: number;
  idempotencyKeys: number;
  searchLog: number;
  boardViews: number;
  sessions: number;
  jobUniqueLocks: number;
};

const cutoff = (now: Date, days: number): Date => new Date(now.getTime() - days * 86_400_000);

async function drainPruneTable(
  prune: (cutoff: Date) => Promise<number>,
  cutoffDate: Date,
  isolate?: PruneIsolation["isolate"],
): Promise<{ total: number; capped: boolean }> {
  if (isolate) return isolate((scopedPrune) => drainPruneTable(scopedPrune, cutoffDate));
  let total = 0;
  let last = 0;
  for (let i = 0; i < PRUNE_DELETE_MAX_BATCHES; i++) {
    const n = await prune(cutoffDate);
    total += n;
    if (n === 0) return { total, capped: false };
    last = n;
  }
  return { total, capped: last === PRUNE_DELETE_BATCH_SIZE };
}

/**
 * Cap-hit signal: a full final prune batch means rows may still be pending
 * past the per-pass ceiling, so sustained over-cap inflow would violate
 * retention indefinitely with no page. Only the class reaches the page line
 * (never a message): table names, counts and SQL stay out of it.
 */
export class PruneBatchCapError extends Error {
  constructor() {
    super("prune batch cap hit with rows possibly pending");
    this.name = "PruneBatchCapError";
  }
}

/**
 * Resolved-partial-failure signal: a scheduled reconcile pass committed with
 * one or more isolated dispatch failures while healthy keys still dispatched.
 * Only the class reaches the page line (never a key, message, SQL or count):
 * the wrapper emits it after the flight commits, so a later flight failure
 * cannot be muted by this earlier page. A direct reconcileEvents call never
 * emits it; the scheduled wrapper owns the page.
 */
export class ReconcilePartialFailureError extends Error {
  constructor() {
    super("reconcile pass completed with isolated dispatch failures");
    this.name = "ReconcilePartialFailureError";
  }
}

/**
 * One table drain that failed while the rest of the pass settled. `table` is
 * a PruneCounts key in canonical table order; `error` preserves the original
 * rejection identity for whole-flight reporting when no reporter is supplied.
 */
export type PruneTableFailure = { table: keyof PruneCounts; error: unknown };

export async function pruneModelTables(
  stores: PruneStores,
  now: Date = new Date(),
  opts?: {
    v12EffectiveAt?: Date;
    reportCap?: (capped: boolean) => void;
    reportFailures?: (failures: readonly PruneTableFailure[]) => void;
  },
): Promise<PruneCounts> {
  const locks = stores.jobUniqueLocks ?? { sweepExpired: async (_d: Date): Promise<number> => 0 };
  // Sequential per-table drains in canonical order: every started drain
  // settles before the pass reports (never fail-fast), and one table's SQL
  // error never aborts its siblings. Concurrent drains on a single flight
  // transaction interleave savepoints and one rollback destroys its peers,
  // so tables drain one at a time inside the flight while the lock sweep
  // keeps its per-statement dispatch-pool boundary (see worker.ts). A failed
  // table contributes 0: partial batches from a failed drain are rolled back
  // (or discarded) and must never surface as successful-looking counts.
  const failures: PruneTableFailure[] = [];
  let agentEventAudits = { total: 0, capped: false };
  try {
    agentEventAudits = await drainPruneTable(
      (c) => stores.agentEventAudits.pruneOlderThan(c),
      cutoff(now, AGENT_EVENT_AUDIT_RETENTION_DAYS),
      stores.agentEventAudits.isolate,
    );
  } catch (error) {
    failures.push({ table: "agentEventAudits", error });
  }
  let accessLog = { total: 0, capped: false };
  try {
    accessLog = await drainPruneTable(
      (c) => stores.accessLog.pruneOlderThan(c),
      v12PruneCutoff(now, cutoff(now, MEMBER_ACCESS_LOG_RETENTION_DAYS), 24, opts?.v12EffectiveAt),
      stores.accessLog.isolate,
    );
  } catch (error) {
    failures.push({ table: "accessLog", error });
  }
  let joinAttempts = { total: 0, capped: false };
  try {
    joinAttempts = await drainPruneTable(
      (c) => stores.joinAttempts.pruneOlderThan(c),
      joinAttemptPruneCutoff(now, opts?.v12EffectiveAt),
      stores.joinAttempts.isolate,
    );
  } catch (error) {
    failures.push({ table: "joinAttempts", error });
  }
  let idempotencyKeys = { total: 0, capped: false };
  try {
    idempotencyKeys = await drainPruneTable(
      (c) => stores.idempotencyKeys.pruneOlderThan(c),
      cutoff(now, IDEMPOTENCY_KEY_RETENTION_DAYS),
      stores.idempotencyKeys.isolate,
    );
  } catch (error) {
    failures.push({ table: "idempotencyKeys", error });
  }
  let searchLog = { total: 0, capped: false };
  try {
    searchLog = await drainPruneTable(
      (c) => stores.searchLog.pruneOlderThan(c),
      v12PruneCutoff(now, cutoff(now, EVENT_SEARCH_LOG_RETENTION_DAYS), 25, opts?.v12EffectiveAt),
      stores.searchLog.isolate,
    );
  } catch (error) {
    failures.push({ table: "searchLog", error });
  }
  let boardViews = { total: 0, capped: false };
  try {
    boardViews = await drainPruneTable(
      (c) => stores.boardViews.pruneOlderThan(c),
      v12PruneCutoff(now, cutoff(now, BOARD_VIEW_LOG_RETENTION_DAYS), 25, opts?.v12EffectiveAt),
      stores.boardViews.isolate,
    );
  } catch (error) {
    failures.push({ table: "boardViews", error });
  }
  let sessions = { total: 0, capped: false };
  try {
    const isolate = stores.sessions.isolate;
    sessions = await drainPruneTable((d) => stores.sessions.sweepExpired(d), now, isolate);
  } catch (error) {
    failures.push({ table: "sessions", error });
  }
  let jobUniqueLocks = { total: 0, capped: false };
  try {
    jobUniqueLocks = await drainPruneTable((d) => locks.sweepExpired(d), now, locks.isolate);
  } catch (error) {
    failures.push({ table: "jobUniqueLocks", error });
  }
  const optionalCounts: Partial<Record<OptionalPruneTable, number>> = {};
  let optionalPruneCapped = false;
  for (const [table, store, months] of [
    ["hiddenReviews", stores.reviewRetention?.hiddenReviews, GAME_REVIEW_RETENTION_MONTHS],
    [
      "undecidedReviewReports",
      stores.reviewRetention?.undecidedReviewReports,
      GAME_REVIEW_RETENTION_MONTHS,
    ],
    ["reviewDecisions", stores.reviewRetention?.reviewDecisions, GAME_REVIEW_RETENTION_MONTHS],
    ["memberGameLists", stores.memberGameLists, ACCOUNT_GAME_RETENTION_MONTHS],
    ["memberAlertEmails", stores.memberAlertEmails, ACCOUNT_GAME_RETENTION_MONTHS],
  ] as const) {
    if (!store) continue;
    optionalCounts[table] = 0;
    try {
      const { total, capped } = await drainPruneTable(
        (at) => store.pruneOlderThan(at),
        subtractUtcMonths(now, months),
        store.isolate,
      );
      optionalCounts[table] = total;
      optionalPruneCapped ||= capped;
    } catch (error) {
      failures.push({ table, error });
    }
  }
  const counts = {
    agentEventAudits: agentEventAudits.total,
    accessLog: accessLog.total,
    joinAttempts: joinAttempts.total,
    idempotencyKeys: idempotencyKeys.total,
    searchLog: searchLog.total,
    boardViews: boardViews.total,
    sessions: sessions.total,
    jobUniqueLocks: jobUniqueLocks.total,
    ...optionalCounts,
  };
  const cappedTables = (
    [
      ["agentEventAudits", agentEventAudits.capped],
      ["accessLog", accessLog.capped],
      ["joinAttempts", joinAttempts.capped],
      ["idempotencyKeys", idempotencyKeys.capped],
      ["searchLog", searchLog.capped],
      ["boardViews", boardViews.capped],
      ["sessions", sessions.capped],
      ["jobUniqueLocks", jobUniqueLocks.capped],
    ] as const
  )
    .filter(([, capped]) => capped)
    .map(([name]) => name);
  const capped = cappedTables.length > 0 || optionalPruneCapped;
  if (jobUniqueLocks.capped) {
    console.warn("Model prune pass hit per-table batch cap with rows possibly pending.", {
      ...counts,
      cappedTables,
    });
  }
  opts?.reportCap?.(capped);
  if (failures.length > 0) {
    opts?.reportFailures?.(failures);
    if (opts?.reportFailures !== undefined) return counts;
    throw failures[0]!.error;
  }
  const deferred = opts?.reportCap !== undefined;
  if (capped && !deferred) {
    try {
      alertScheduledFailing("model:prune", new PruneBatchCapError());
    } catch {}
  } else if (!capped && Object.values(counts).some((n) => n > 0))
    console.info("Model prune pass completed.", counts);
  return counts;
}

/** Route a Cron Trigger by its expression. Unknown crons throw (fail loudly). */
export async function runScheduled(
  cron: string,
  flight: SingleFlight,
  jobs: {
    reconcile: (db: TxClient) => Promise<unknown>;
    prune: (db: TxClient) => Promise<unknown>;
  },
): Promise<boolean> {
  if (cron === RECONCILE_CRON)
    return flight("events:reconcile", async (db) => void (await jobs.reconcile(db)));
  if (cron === PRUNE_CRON) return flight("model:prune", async (db) => void (await jobs.prune(db)));
  throw new Error(`unknown cron trigger: ${cron}`);
}
