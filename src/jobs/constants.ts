export const SYNC_EVENT = {
  debounceSeconds: 10,
  uniqueForSeconds: 300,
  backoffSeconds: [10, 60, 300, 900, 3600],
  tries: 6,
} as const;

export const CALL_INTERNAL_ACTION = {
  tries: 5,
  backoffSeconds: [5, 15, 60, 180],
} as const;

export const ANNOUNCEMENT_RECONCILIATION_REASON = "announcement.post requires reconciliation";

export const MEMBER_ACCESS_LOG_RETENTION_DAYS = 90;
export const AGENT_EVENT_AUDIT_RETENTION_DAYS = 90;
export const JOIN_ATTEMPT_RETENTION_DAYS = 90;
export const IDEMPOTENCY_KEY_RETENTION_DAYS = 90;
export const EVENT_SEARCH_LOG_RETENTION_DAYS = 90;
export const BOARD_VIEW_LOG_RETENTION_DAYS = 90;
export const RECONCILE_CRON = "*/10 * * * *";
export const PRUNE_CRON = "0 0 * * *"; // routes/console.php:19 daily() (Laravel daily = 00:00)
// Max stale events one reconcile pass redispatches. The stale selection is
// paged deterministically (`ORDER BY event_key` + `LIMIT`); each pass asks
// the store for exactly one page and dispatches at most that many keys in
// the returned order. Dirty rows parked behind a permanently undispatchable
// pending request (budget spent, null deadline) are not stale and never
// consume page slots. Other leftovers stay stale, so the next pass (every
// ten minutes per RECONCILE_CRON) picks them up once earlier keys have synced.
// The bound keeps a large dirty backlog from exceeding Worker CPU/time
// limits mid-loop and repeating identically each pass. The pass result and
// its single completion log line carry the deferred remainder next to the
// other counts; cadence, dispatch semantics and retention are unchanged.
export const RECONCILE_REDISPATCH_PAGE_SIZE = 200;
// Max rows one daily pass deletes per pruned table, including the scheduled
// web_sessions expiry sweep. Postgres DELETE takes no LIMIT, so each
// statement deletes the oldest N ids (age tables) or N expiry-eligible
// session hashes (`expires_at <= now`, expiry-exact rows go, live rows stay)
// via a subselect and reports the exact count through RETURNING. The pass
// repeats the batched statement until an empty batch proves the backlog
// drained (a short non-empty batch is not proof: a SKIP LOCKED candidate
// window can hide unvisited unlocked rows behind lock-held ones), so a
// backlog above one batch clears in a single pass instead of piling past
// retention. The loop stops after PRUNE_DELETE_MAX_BATCHES
// batches per table (100k rows) to bound the `model:prune` single-flight
// hold; a final full batch pages once via `scheduled.failing@model:prune`
// (one redacted line, no table detail) with rows possibly pending, for any
// table including the session sweep. A later pass drains leftovers;
// session lifetime is unchanged.
export const PRUNE_DELETE_BATCH_SIZE = 1000;
export const PRUNE_DELETE_MAX_BATCHES = 100;
export const LEDGER_DB_TIMEOUT_MS = 2000;
export const LEDGER_DB_LOCK_TIMEOUT_MS = LEDGER_DB_TIMEOUT_MS - 50;

/** Gap before the attempt after `attempts` (1-based), holding at the last value (nextDelay / backoffFor). */
export function backoffFor(backoff: readonly number[], attempts: number): number {
  return backoff[Math.max(1, attempts) - 1] ?? backoff[backoff.length - 1]!;
}
