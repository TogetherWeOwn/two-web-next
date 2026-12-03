import type postgres from "postgres";
import type { Env } from "../env";
import type { Sql } from "../sessions";

// Explicit local/dev configuration wins. Hyperdrive is used only when that
// configuration is absent, never as a retry after a connection failure.
export function databaseUrl(env: Pick<Env, "DATABASE_URL" | "DB">): string | undefined {
  return env.DATABASE_URL || env.DB?.connectionString;
}

// Homepage counts and profile stats read the bot-owned `web_v1` views, which
// live in the bot database — never in the web database above. Same selection
// rule, own binding: an explicit local/dev URL wins, else the BOT_DB
// Hyperdrive binding. Absent both, counts and stats degrade to hidden; the
// web DB is never a fallback because it holds no `web_v1` views.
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

/** The bound as one install statement, shared by every choke point. */
export const PER_REQUEST_STATEMENT_TIMEOUT_LOCAL = `SET LOCAL statement_timeout = '${PER_REQUEST_STATEMENT_TIMEOUT_MS}ms'`;

/** The slice of a reserved postgres.js connection one bound statement needs. */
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
  return runReservedStatement(await reserve(), text, statement);
}

async function runReservedStatement<T>(
  connection: BoundConnection,
  text: string,
  statement: (connection: BoundConnection) => PromiseLike<T>,
): Promise<T> {
  const pipelined = pipelinableRead(text);
  let open = false;
  let committing = false;
  try {
    await connection.unsafe("begin");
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
    return results[1] as T;
  } catch (error) {
    if (open && !committing && (error as { index?: number }).index !== 2) {
      try {
        await connection.unsafe("rollback");
      } catch {
        // The original error is the outcome; a rollback on a dead connection
        // must not replace it.
      }
    }
    throw error;
  } finally {
    connection.release();
  }
}

type QueuedRead = {
  text: string;
  statement: (connection: BoundConnection) => PromiseLike<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
};

/**
 * Plain SELECTs on one `max: 1` client queue behind its single reservation;
 * run one by one, each costs its own two round trips. Instead, every read
 * waiting when the reservation is granted shares one bound transaction:
 * BEGIN alone, then SET LOCAL, the SELECTs and COMMIT as one batch. That is
 * two round trips for the whole group, the same shape Hyperdrive sees for a
 * single read. Under READ COMMITTED each statement still takes its own
 * snapshot, and statement_timeout still bounds each one. A lone read runs
 * exactly as runBoundStatement. If a group fails, the failing read rejects
 * with its own error and every other read re-runs alone, so one bad read
 * never fails its neighbours.
 */
function boundReadGroups(reserve: () => Promise<BoundConnection>) {
  const queued: QueuedRead[] = [];
  let draining = false;
  const runAlone = (read: QueuedRead) =>
    runBoundStatement(reserve, read.text, read.statement).then(read.resolve, read.reject);
  const runGroup = async (connection: BoundConnection, group: QueuedRead[]) => {
    let results: unknown[] | undefined;
    let failure: { error: unknown; index?: number } | undefined;
    let open = false;
    try {
      await connection.unsafe("begin");
      open = true;
      results = await connection.batch([
        connection.unsafe(PER_REQUEST_STATEMENT_TIMEOUT_LOCAL),
        ...group.map(
          (read) => read.statement(connection) as unknown as postgres.PendingQuery<postgres.Row[]>,
        ),
        connection.unsafe("commit"),
      ]);
    } catch (error) {
      failure = { error, index: (error as { index?: number }).index };
      if (open && failure.index !== group.length + 1) {
        try {
          await connection.unsafe("rollback");
        } catch {
          // As in runReservedStatement: the original error is the outcome.
        }
      }
    } finally {
      connection.release();
    }
    if (results) {
      group.forEach((read, i) => read.resolve(results[i + 1]));
      return;
    }
    const at = failure?.index;
    const culprit = at !== undefined && at >= 1 && at <= group.length ? group[at - 1] : undefined;
    culprit?.reject(failure?.error);
    await Promise.all(group.filter((read) => read !== culprit).map(runAlone));
  };
  const drain = async () => {
    draining = true;
    try {
      while (queued.length > 0) {
        let connection: BoundConnection;
        try {
          connection = await reserve();
        } catch (error) {
          for (const read of queued.splice(0)) read.reject(error);
          continue;
        }
        const group = queued.splice(0);
        const [only] = group;
        if (group.length === 1 && only) {
          await runReservedStatement(connection, only.text, only.statement).then(
            only.resolve,
            only.reject,
          );
        } else {
          await runGroup(connection, group);
        }
      }
    } finally {
      draining = false;
    }
  };
  return <T>(text: string, statement: (connection: BoundConnection) => PromiseLike<T>) =>
    new Promise<T>((resolve, reject) => {
      queued.push({ text, statement, resolve: resolve as (value: unknown) => void, reject });
      if (!draining) void drain();
    });
}

type ReserveCapableSql = Sql & { reserve: () => Promise<BoundConnection> };

/**
 * Bound Sql-seam adapter: every statement runs in its own short transaction
 * starting with SET LOCAL statement_timeout, in two or three round trips
 * (see runBoundStatement). One statement per transaction keeps each statement's
 * snapshot exactly as autocommit would, so wrapping changes nothing but the
 * bound. Minimal injected doubles without `reserve` (the roster.ts
 * precedent) run unmodified: production builders always pass a native
 * postgres.js client, and store injection is tests-only. Wrapping twice is a
 * no-op: the adapter exposes no `reserve`, so an outer wrap passes it
 * through to the single inner bound.
 */
export function withPerRequestStatementBound(sql: Sql): Sql {
  const store = sql as Partial<ReserveCapableSql>;
  if (typeof store.reserve !== "function") return sql;
  const reserve = store.reserve.bind(sql);
  const call = (<T>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T> =>
    runBoundStatement(reserve, strings[0] ?? "", (connection) =>
      (connection as unknown as Sql)<T>(strings, ...values),
    )) as Sql;
  call.unsafe = (query: string) =>
    runBoundStatement(reserve, query, (connection) => connection.unsafe(query));
  return call;
}

/**
 * Install the per-request statement bound on an owned, freshly created
 * postgres.js client (the dbFor path): top-level `unsafe` queries each run
 * in a short transaction starting with SET LOCAL statement_timeout, two or
 * three round trips each (runBoundStatement), and `begin` injects the same statement
 * first so transaction bodies are bounded too. Plain SELECTs that wait for
 * the same reservation share one bound transaction (boundReadGroups). Mutates and returns the
 * client — call only on a client nothing else holds. The `unsafe`
 * replacement keeps the PendingQuery surface the two consumers need: await
 * plus `.values()` for drizzle's mapped rows, and `.execute()` passed
 * straight through to the native client for postgres.js `begin` internals;
 * every other member passes through to the native client untouched.
 */
export function installPerRequestStatementBound<TClient extends postgres.Sql>(
  client: TClient,
): TClient {
  const rawUnsafe = client.unsafe.bind(client) as (...args: Parameters<postgres.Sql["unsafe"]>) => {
    execute: () => Promise<unknown>;
  };
  const rawBegin = client.begin.bind(client) as unknown as (
    ...call: [...unknown[], (tx: postgres.Sql) => Promise<unknown>]
  ) => Promise<unknown>;
  const reserve = client.reserve.bind(client) as () => Promise<BoundConnection>;
  const groupRead = boundReadGroups(reserve);
  const run = <T>(text: string, statement: (connection: BoundConnection) => PromiseLike<T>) =>
    pipelinableRead(text)
      ? groupRead(text, statement)
      : runBoundStatement(reserve, text, statement);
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
    return rawBegin(...head, async (tx: postgres.Sql) => {
      await tx.unsafe(PER_REQUEST_STATEMENT_TIMEOUT_LOCAL);
      return fn(tx);
    });
  }) as unknown as TClient["begin"];
  client.unsafe = boundUnsafe;
  client.begin = boundBegin;
  return client;
}
