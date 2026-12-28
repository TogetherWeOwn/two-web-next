import { PER_REQUEST_STATEMENT_TIMEOUT_LOCAL } from "../db/connection";
import type { Sql } from "../sessions";

export const WEB_THROTTLE_LOCK_TIMEOUT_MS = 2000;

export type ThrottleVerdict = { limited: false } | { limited: true; retryAfter: number };
type ThrottlePruneFailure = "deadline" | { err: unknown };

export const THROTTLE_COUNTER_RETENTION_MINUTES = 5;

const THROTTLE_PRUNE_WAIT_MS = 2_000;

type PipelineConnection = Sql & {
  batch: (parts: unknown[]) => Promise<unknown[]>;
  release: () => void;
};
type PipelineCapableSql = Sql & { reserve: () => Promise<PipelineConnection> };

/**
 * Run one explicit transaction in two round trips on a reserved connection:
 * BEGIN alone (Hyperdrive sees the transaction before any statement, as in
 * src/db/connection.ts), then every statement plus COMMIT as one pipelined
 * batch. Both callers here may lose a committed reply safely: a lost charge
 * or prune reply costs one counted hit or one pruned batch, never a credential.
 * A failure before COMMIT leaves the transaction aborted, so it is rolled
 * back on the same reservation; a failed COMMIT leaves the connection
 * non-idle, which postgres.js closes on release instead of reusing.
 */
async function pipelinedTransaction(
  sql: PipelineCapableSql,
  statements: (tx: Sql) => unknown[],
): Promise<unknown[]> {
  const connection = await sql.reserve();
  try {
    await connection.unsafe("begin");
    const parts = statements(connection);
    try {
      return await connection.batch([...parts, connection.unsafe("commit")]);
    } catch (error) {
      if ((error as { index?: number }).index !== parts.length) {
        try {
          await connection.unsafe("rollback");
        } catch {}
      }
      throw error;
    }
  } finally {
    connection.release();
  }
}

/** Postgres `text` type OID. */
const TEXT_OID = 25;

const canPipeline = (sql: Sql): sql is PipelineCapableSql =>
  typeof (sql as Partial<PipelineCapableSql>).reserve === "function";

/** Charge the shared Postgres window; the caller owns outage policy and cleanup. */
export async function chargeWebThrottle(
  sql: Sql,
  bucket: string,
  max: number,
): Promise<ThrottleVerdict> {
  const lockTimeout = `SET LOCAL lock_timeout = '${WEB_THROTTLE_LOCK_TIMEOUT_MS}ms'`;
  const lockKey = `web-throttle:${bucket}`;
  const lock = (tx: Sql, key: unknown) =>
    tx`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  // Count and charge in one statement whose snapshot starts after the lock
  // statement returned, so it sees every hit the previous holder committed.
  // now() is transaction-start time, which can precede a long lock wait.
  const charge = (tx: Sql, key: unknown) => tx<{ n: number; wait: number }[]>`
    WITH counted AS (
      SELECT count(*)::int AS n,
        coalesce(ceil(extract(epoch FROM (min(at) + interval '60 seconds' - clock_timestamp()))), 1)::int AS wait
      FROM web_throttle_hits WHERE bucket = ${key} AND at > clock_timestamp() - interval '60 seconds'
    ), charged AS (
      INSERT INTO web_throttle_hits (bucket, at)
      SELECT ${key}, clock_timestamp() FROM counted WHERE n < ${max}::numeric
      RETURNING 1
    )
    SELECT n, wait FROM counted`;
  const verdictOf = (rows: { n: number; wait: number }[]): ThrottleVerdict => {
    const r = rows[0];
    return r && r.n >= max
      ? { limited: true, retryAfter: Math.max(1, r.wait) }
      : { limited: false };
  };
  if (canPipeline(sql)) {
    // Strings bind as typed text: with prepare: false, an untyped string
    // makes postgres.js wait for the server's Describe reply before it sends
    // the statement, which would split the batch into extra round trips.
    // Finite numbers need no type; the budget is cast to numeric so any
    // finite budget the callers accept still compares.
    const text = (tx: Sql, value: string) =>
      (tx as Sql & { typed: (value: unknown, oid: number) => unknown }).typed(value, TEXT_OID);
    const results = await pipelinedTransaction(sql, (tx) => [
      tx.unsafe(lockTimeout),
      tx.unsafe(PER_REQUEST_STATEMENT_TIMEOUT_LOCAL),
      lock(tx, text(tx, lockKey)),
      charge(tx, text(tx, bucket)),
    ]);
    return verdictOf(results[3] as { n: number; wait: number }[]);
  }
  const store = sql as Sql & {
    begin: (run: (tx: Sql) => Promise<ThrottleVerdict>) => Promise<ThrottleVerdict>;
  };
  return store.begin(async (tx) => {
    await tx.unsafe(lockTimeout);
    await tx.unsafe(PER_REQUEST_STATEMENT_TIMEOUT_LOCAL);
    await lock(tx, lockKey);
    const rows = await tx<{ n: number; wait: number }[]>`
      SELECT count(*)::int AS n,
        coalesce(ceil(extract(epoch FROM (min(at) + interval '60 seconds' - clock_timestamp()))), 1)::int AS wait
      FROM web_throttle_hits WHERE bucket = ${bucket} AND at > clock_timestamp() - interval '60 seconds'`;
    const verdict = verdictOf(rows);
    if (!verdict.limited) {
      await tx`INSERT INTO web_throttle_hits (bucket, at) VALUES (${bucket}, clock_timestamp())`;
    }
    return verdict;
  });
}

export async function pruneWebThrottle(sql: Sql): Promise<ThrottlePruneFailure | null> {
  const pruneTimeout = `SET LOCAL statement_timeout = '${THROTTLE_PRUNE_WAIT_MS}ms'`;
  const pruneDelete = (tx: Sql) =>
    tx`DELETE FROM web_throttle_hits USING (SELECT id FROM web_throttle_hits WHERE at < statement_timestamp() - make_interval(mins => ${THROTTLE_COUNTER_RETENTION_MINUTES}) ORDER BY id LIMIT 1000 FOR UPDATE SKIP LOCKED) AS candidates WHERE web_throttle_hits.id = candidates.id`;
  const pruneStore = sql as Sql & {
    begin: (run: (tx: Sql) => Promise<void>) => Promise<void>;
  };
  const prune = (async () => {
    try {
      if (canPipeline(sql)) {
        await pipelinedTransaction(sql, (tx) => [tx.unsafe(pruneTimeout), pruneDelete(tx)]);
      } else {
        await pruneStore.begin(async (tx) => {
          await tx.unsafe(pruneTimeout);
          await pruneDelete(tx);
        });
      }
      return null;
    } catch (err) {
      return { err };
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"deadline">((resolve) => {
    timer = setTimeout(() => resolve("deadline"), THROTTLE_PRUNE_WAIT_MS);
  });
  try {
    return await Promise.race([prune, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Allow a missing store, refuse a busy bucket, and leave all other admission
 * errors to the caller's outage policy. Report cleanup failures separately.
 */
export async function checkWebThrottle(
  sql: Sql | null,
  bucket: string,
  max: number,
  onPruneFailure?: (failure: ThrottlePruneFailure) => void | Promise<void>,
): Promise<ThrottleVerdict> {
  if (!sql) return { limited: false };

  let verdict: ThrottleVerdict;
  try {
    verdict = await chargeWebThrottle(sql, bucket, max);
  } catch (err) {
    if ((err as { code?: unknown } | null | undefined)?.code !== "55P03") throw err;
    verdict = { limited: true, retryAfter: 1 };
  }
  const failure = await pruneWebThrottle(sql);
  if (failure !== null && onPruneFailure) {
    void Promise.resolve()
      .then(() => onPruneFailure(failure))
      .catch(() => undefined);
  }
  return verdict;
}
