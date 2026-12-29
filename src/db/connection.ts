import type postgres from "postgres";
import type { Env } from "../env";
import type { Sql, TransactionalSql } from "../sessions";
import { isConnectionLost, isUnexplainedLoss } from "./errors";

export function databaseUrl(env: Pick<Env, "DATABASE_URL" | "DB">): string | undefined {
  return env.DATABASE_URL || env.DB?.connectionString;
}

export function botDatabaseUrl(env: Pick<Env, "BOT_DATABASE_URL" | "BOT_DB">): string | undefined {
  return env.BOT_DATABASE_URL || env.BOT_DB?.connectionString;
}

// Hyperdrive pools underneath the per-request client: no prepared statements
// or extra type-discovery round trips.
export const databaseOptions = {
  max: 1,
  idle_timeout: 10,
  connect_timeout: 10,
  prepare: false,
  fetch_types: false,
};

type Closable = { end: (options: { timeout: number }) => Promise<unknown> };

/** Closes a client whose work is done. A failed close never replaces the work's result. */
export async function closeClient(client: Closable | undefined, timeout: number): Promise<void> {
  await closeClientOrThrow(client, timeout).catch(() => undefined);
}

/**
 * Closes a client and throws if that fails, even after the work succeeded.
 * biome.json lists the callers that already depended on this. New code calls closeClient.
 */
export async function closeClientOrThrow(
  client: Closable | undefined,
  timeout: number,
): Promise<void> {
  await client?.end({ timeout });
}

// Per-request statement bound: 5 seconds, installed as `SET LOCAL
// statement_timeout` as the first statement of a short explicit transaction
// around each request-path operation (session reads/writes, throttle
// admission, dbFor queries). A stuck Postgres backend cancels with 57014
// into the existing honest-outage handling instead of wedging the request.
// The transaction shape is the point: Hyperdrive pools in transaction mode
// and RESETs pooled connections on return, so session-level state (startup
// GUCs, bare SET) is documented-unsupported there and would silently not
// bind production, while per-transaction SET LOCAL is the documented
// mechanism and behaves identically on a direct connection:
// https://developers.cloudflare.com/hyperdrive/concepts/connection-pooling/
// https://developers.cloudflare.com/hyperdrive/reference/supported-databases-and-features/
// Normal per-request statements are millisecond-scale single-row work, and
// the fresh-login lock wait (10 s) and the connect timeout above both sit
// above this bound. Never add this to databaseOptions: that object stays
// bare so pooled and injected/shared clients are never bounded here — each
// choke point opts in through the helpers below. Tighter per-path bounds
// (roster 500 ms, throttle prune, access log) keep their own SET LOCAL /
// set_config, which override this value inside their transactions.
export const PER_REQUEST_STATEMENT_TIMEOUT_MS = 5_000;

export const PER_REQUEST_STATEMENT_TIMEOUT_LOCAL = `SET LOCAL statement_timeout = '${PER_REQUEST_STATEMENT_TIMEOUT_MS}ms'`;

type BoundConnection = Pick<postgres.ReservedSql, "unsafe" | "batch" | "release">;

// A plain SELECT is the only shape whose COMMIT reply may be pipelined: a
// lost reply then loses nothing. The same conservative rule as
// readStatement in src/db/member-reads.ts: a WITH can hide a write.
const pipelinableRead = (text: string) => /^\s*select\b/i.test(text);

/**
 * Run one statement in its own explicit transaction that starts with the
 * SET LOCAL bound, on one reserved connection, in fewer round trips than
 * four sequential ones through `begin`. BEGIN goes first and its reply is
 * awaited, so the statement reaches Hyperdrive on a connection already
 * reported inside a transaction, the state it saw before, and stays out of
 * the query cache. SET LOCAL and the statement then go as one batch. A plain
 * SELECT pipelines COMMIT into that batch too (two round trips). Any other
 * statement waits for its own result before COMMIT is sent (three), so a
 * write never commits without its caller having received the result; a
 * session rotation, for one, is never committed while its new token is lost.
 * A failure after BEGIN and before COMMIT leaves the transaction aborted, so
 * it is rolled back on the same reservation. A failed COMMIT either ended
 * the transaction or left the connection non-idle, which postgres.js
 * closes on release instead of reusing. The reservation keeps other
 * statements on a shared `max: 1` client out of the transaction.
 */
async function runBoundStatement<T>(
  reserve: () => Promise<BoundConnection>,
  text: string,
  statement: (connection: BoundConnection) => PromiseLike<T>,
): Promise<T> {
  const connection = await reserve();
  try {
    const outcome = await runReservedStatement(connection, text, statement);
    if (outcome.kind === "ok") return outcome.value;
    throw outcome.error;
  } finally {
    connection.release();
  }
}

type StatementOutcome<T> =
  | { kind: "ok"; value: T }
  | { kind: "failed"; error: unknown }
  | { kind: "retryable-loss"; error: unknown; replay: boolean }
  | { kind: "connection-lost"; error: unknown; loss: unknown };

async function runReservedStatement<T>(
  connection: BoundConnection,
  text: string,
  statement: (connection: BoundConnection) => PromiseLike<T>,
  begin = "begin",
  canReplay = false,
): Promise<StatementOutcome<T>> {
  const pipelined = pipelinableRead(text);
  let open = false;
  let committing = false;
  try {
    await connection.unsafe(begin);
    open = true;
    const parts = [
      connection.unsafe(PER_REQUEST_STATEMENT_TIMEOUT_LOCAL),
      statement(connection) as unknown as postgres.PendingQuery<postgres.Row[]>,
    ];
    if (pipelined) parts.push(connection.unsafe("commit"));
    const results = await connection.batch(parts);
    if (!pipelined) {
      committing = true;
      await connection.unsafe("commit");
    }
    return { kind: "ok", value: results[1] as T };
  } catch (error) {
    if (isConnectionLost(error)) {
      // BEGIN is awaited separately. Only a server error at SET LOCAL proves
      // the pipelined SELECT never ran. A socket cut can name any unanswered part.
      const at = (error as { index?: number }).index;
      const unexplained = isUnexplainedLoss(error);
      if (!open || (!unexplained && at === 0)) {
        return { kind: "retryable-loss", error, replay: false };
      }
      if (canReplay && (unexplained || at !== 1)) {
        return { kind: "retryable-loss", error, replay: true };
      }
      return { kind: "connection-lost", error, loss: error };
    }
    // A cancelled COMMIT can leave PostgreSQL in a failed transaction. A grouped
    // retry must clear it before the next sibling can use this same reservation.
    const commitFailed = committing || (error as { index?: number }).index === 2;
    if (open && (!commitFailed || begin === "begin read only")) {
      try {
        await connection.unsafe("rollback");
      } catch (rollbackError) {
        return { kind: "connection-lost", error, loss: rollbackError };
      }
    } else if (open) {
      return { kind: "connection-lost", error, loss: error };
    }
    return { kind: "failed", error };
  }
}

type QueuedRead = {
  text: string;
  /** Read only from the first shared transaction on, so a rerun cannot write either. */
  begin?: "begin read only";
  /** One possible replay per survivor, independent of how many leases fail before SELECT. */
  canReplay?: boolean;
  statement: (connection: BoundConnection) => PromiseLike<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
};

/**
 * The reads issued with no write or `begin` between them, and how many of the
 * leases they requested are still queued. Each lease answers every waiting
 * read, so a read put back after a lost connection runs ahead of later writes.
 * Once a loss names no read, `alone` makes the rest of the queue run one
 * transaction per read: a second loss then costs only the read it interrupts.
 */
type ReadQueue = {
  waiting: QueuedRead[];
  leases: number;
  alone?: boolean;
  refusal?: unknown;
};

// A SELECT can still change its transaction or the database: set_config,
// locks, sequences, notifications, large objects, dblink. Quotes are dropped
// before matching, so `pg_catalog."set_config"(...)` is caught too, and any
// comment or Unicode identifier fails closed. Such a statement never shares
// a transaction with other reads.
const groupableRead = (text: string) =>
  pipelinableRead(text) &&
  !/;|u&"|--|\/\*/i.test(text) &&
  !/set_config|advisory|nextval|setval|notify|lo_|dblink|\bfor\s+(?:update|share|no\s+key|key\s+share)\b/i.test(
    text.replaceAll('"', ""),
  );

type GroupOutcome =
  | { kind: "ok" }
  | { kind: "read-failed"; culprit: QueuedRead; error: unknown; remaining: QueuedRead[] }
  | {
      kind: "connection-lost";
      loss: unknown;
      unexplained: boolean;
      culprit?: { read: QueuedRead; error: unknown } | undefined;
      remaining: QueuedRead[];
    };

function boundReadGroups(reserve: () => Promise<BoundConnection>) {
  let current: ReadQueue = { waiting: [], leases: 0 };
  // A new lease would queue behind later writes and `begin`, so without one left the reads reject.
  const rejectStranded = (queue: ReadQueue, error: unknown) => {
    if (queue.leases > 0) return;
    for (const read of queue.waiting.splice(0)) read.reject(queue.refusal ?? error);
  };
  const runAlone = async (connection: BoundConnection, reads: QueuedRead[], queue: ReadQueue) => {
    for (const [i, read] of reads.entries()) {
      const outcome = await runReservedStatement(
        connection,
        read.text,
        read.statement,
        read.begin,
        read.canReplay,
      );
      switch (outcome.kind) {
        case "ok":
          read.resolve(outcome.value);
          break;
        case "failed":
          read.reject(outcome.error);
          break;
        case "retryable-loss":
          if (outcome.replay) read.canReplay = false;
          queue.alone = true;
          queue.waiting.unshift(...reads.slice(i));
          rejectStranded(queue, outcome.error);
          connection.release();
          return;
        case "connection-lost":
          read.reject(outcome.error);
          queue.waiting.unshift(...reads.slice(i + 1));
          rejectStranded(queue, outcome.loss);
          connection.release();
          return;
      }
    }
    connection.release();
  };
  const executeGroup = async (
    connection: BoundConnection,
    group: [QueuedRead, ...QueuedRead[]],
  ): Promise<GroupOutcome> => {
    let open = false;
    try {
      // Read only: after a lost COMMIT reply these reads can run again, so none may write.
      for (const read of group) read.begin = "begin read only";
      await connection.unsafe("begin read only");
      open = true;
      const results = await connection.batch([
        connection.unsafe(PER_REQUEST_STATEMENT_TIMEOUT_LOCAL),
        ...group.map(
          (read) => read.statement(connection) as unknown as postgres.PendingQuery<postgres.Row[]>,
        ),
        connection.unsafe("commit"),
      ]);
      group.forEach((read, i) => read.resolve(results[i + 1]));
      return { kind: "ok" };
    } catch (error) {
      const at = (error as { index?: number }).index;
      const [leader] = group;
      if (isConnectionLost(error)) {
        const unexplained = isUnexplainedLoss(error);
        const named = at === undefined || unexplained ? undefined : group[at - 1];
        return {
          kind: "connection-lost",
          loss: error,
          unexplained,
          culprit: named ? { read: named, error } : undefined,
          remaining: group.filter((read) => read !== named),
        };
      }
      const culprit = (at === undefined ? undefined : group[at - 1]) ?? leader;
      const remaining = group.filter((read) => read !== culprit);
      if (open && at === group.length + 1) {
        return {
          kind: "connection-lost",
          loss: error,
          unexplained: false,
          culprit: { read: culprit, error },
          remaining,
        };
      }
      if (open) {
        try {
          await connection.unsafe("rollback");
        } catch (rollbackError) {
          return {
            kind: "connection-lost",
            loss: rollbackError,
            unexplained: isUnexplainedLoss(rollbackError),
            culprit: { read: culprit, error },
            remaining,
          };
        }
      }
      return { kind: "read-failed", culprit, error, remaining };
    }
  };
  const runGroup = async (
    connection: BoundConnection,
    group: [QueuedRead, ...QueuedRead[]],
    queue: ReadQueue,
  ) => {
    const outcome = await executeGroup(connection, group);
    switch (outcome.kind) {
      case "ok":
        connection.release();
        return;
      case "read-failed":
        outcome.culprit.reject(outcome.error);
        for (const read of outcome.remaining) read.canReplay = true;
        await runAlone(connection, outcome.remaining, queue);
        return;
      case "connection-lost":
        outcome.culprit?.read.reject(outcome.culprit.error);
        if (outcome.unexplained) queue.alone = true;
        queue.waiting.unshift(...outcome.remaining);
        rejectStranded(queue, outcome.loss);
        connection.release();
        return;
    }
  };
  return {
    fence: () => {
      current = { waiting: [], leases: 0 };
    },
    read: <T>(text: string, statement: (connection: BoundConnection) => PromiseLike<T>) =>
      new Promise<T>((resolve, reject) => {
        const queue = current;
        const self: QueuedRead = {
          text,
          statement,
          resolve: resolve as (value: unknown) => void,
          reject,
        };
        queue.waiting.push(self);
        queue.leases++;
        reserve().then(
          (connection) => {
            queue.leases--;
            const [first, ...rest] = queue.waiting.splice(0);
            if (!first) {
              connection.release();
              return;
            }
            const reads: [QueuedRead, ...QueuedRead[]] = [first, ...rest];
            if (rest.length > 0 && !queue.alone) void runGroup(connection, reads, queue);
            else void runAlone(connection, reads, queue);
          },
          (error: unknown) => {
            queue.leases--;
            queue.refusal = error;
            const at = queue.waiting.indexOf(self);
            if (at !== -1) {
              queue.waiting.splice(at, 1);
              reject(error);
            }
            rejectStranded(queue, error);
          },
        );
      }),
  };
}

type ReserveCapableSql = Sql & { reserve: () => Promise<BoundConnection> };

export function withPerRequestStatementBound(sql: Sql): TransactionalSql {
  const store = sql as Partial<ReserveCapableSql> & Pick<TransactionalSql, "begin">;
  if (typeof store.reserve !== "function") return sql;
  const reserve = store.reserve.bind(sql);
  const call = (<T>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T> =>
    runBoundStatement(reserve, strings[0] ?? "", (connection) =>
      (connection as unknown as Sql)<T>(strings, ...values),
    )) as TransactionalSql;
  call.unsafe = (query: string) =>
    runBoundStatement(reserve, query, (connection) => connection.unsafe(query));
  const begin = store.begin?.bind(sql);
  if (begin)
    call.begin = (run) =>
      begin(async (tx) => {
        await tx.unsafe(PER_REQUEST_STATEMENT_TIMEOUT_LOCAL);
        return run(tx);
      });
  return call;
}

/**
 * Install the per-request statement bound on an owned, freshly created
 * postgres.js client (the dbFor path): top-level `unsafe` queries each run
 * in a short transaction starting with SET LOCAL statement_timeout, two or
 * three round trips each (runBoundStatement), and `begin` injects the same statement
 * first so transaction bodies are bounded too. With `groupReads`, plain
 * SELECTs waiting for the lease share one bound transaction
 * (boundReadGroups); pass it only for a client whose every caller goes
 * through `unsafe` and `begin` here, as drizzle does in dbFor, so the fence
 * sees every write. Mutates and returns the client — call only on a client
 * nothing else holds. The `unsafe`
 * replacement keeps the PendingQuery surface the two consumers need: await
 * plus `.values()` for drizzle's mapped rows, and `.execute()` passed
 * straight through to the native client for postgres.js `begin` internals;
 * every other member passes through to the native client untouched.
 */
export function installPerRequestStatementBound<TClient extends postgres.Sql>(
  client: TClient,
  { groupReads = false }: { groupReads?: boolean } = {},
): TClient {
  const rawUnsafe = client.unsafe.bind(client) as (...args: Parameters<postgres.Sql["unsafe"]>) => {
    execute: () => Promise<unknown>;
  };
  const rawBegin = client.begin.bind(client) as unknown as (
    ...call: [...unknown[], (tx: postgres.Sql) => Promise<unknown>]
  ) => Promise<unknown>;
  const reserve = client.reserve.bind(client) as () => Promise<BoundConnection>;
  const groups = groupReads ? boundReadGroups(reserve) : undefined;
  const run = <T>(text: string, statement: (connection: BoundConnection) => PromiseLike<T>) => {
    if (groups && groupableRead(text)) return groups.read(text, statement);
    groups?.fence();
    return runBoundStatement(reserve, text, statement);
  };
  const boundUnsafe = ((...args: Parameters<postgres.Sql["unsafe"]>) => {
    let plain: Promise<unknown> | undefined;
    let valued: Promise<unknown> | undefined;
    const pending: PromiseLike<unknown> & {
      values: () => Promise<unknown>;
      execute: () => Promise<unknown>;
    } = {
      then: (onfulfilled, onrejected) =>
        (plain ??= run(args[0], (connection) => connection.unsafe(...args))).then(
          onfulfilled,
          onrejected,
        ),
      values: () => (valued ??= run(args[0], (connection) => connection.unsafe(...args).values())),
      execute: () => rawUnsafe(...args).execute(),
    };
    return pending;
  }) as unknown as TClient["unsafe"];
  const boundBegin = ((...args: unknown[]) => {
    const fn = args[args.length - 1] as (tx: postgres.Sql) => Promise<unknown>;
    const head = args.slice(0, -1);
    groups?.fence();
    return rawBegin(...head, async (tx: postgres.Sql) => {
      await tx.unsafe(PER_REQUEST_STATEMENT_TIMEOUT_LOCAL);
      return fn(tx);
    });
  }) as unknown as TClient["begin"];
  client.unsafe = boundUnsafe;
  client.begin = boundBegin;
  return client;
}
