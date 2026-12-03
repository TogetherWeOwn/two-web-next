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
  fence: number;
  served: boolean;
  /** Set once this read's own lease request was refused. */
  refused?: { error: unknown };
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

/**
 * On a `max: 1` client each bound SELECT waits for the one lease and costs
 * its own two round trips. Here a read that gets the lease also answers the
 * later reads still waiting for theirs: BEGIN alone, then one batch of SET
 * LOCAL, the SELECTs and COMMIT, the shape Hyperdrive already sees for one
 * read. Every read still requests its own lease when issued, and joined
 * reads hand theirs straight back, so lease order is unchanged; a read joins
 * only if no write or `begin` was issued between the two (the fence). Each
 * statement keeps its own READ COMMITTED snapshot and timeout bound; grouped
 * reads share now(). If the group fails, the read it names (else the first)
 * rejects. The first read, whose lease this is, runs again on it; the others
 * go back to waiting on their own lease requests, still queued behind this
 * lease, so they run where they would have run alone.
 */
function boundReadGroups(reserve: () => Promise<BoundConnection>) {
  let waiting: QueuedRead[] = [];
  let fence = 0;
  const runGroup = async (connection: BoundConnection, group: QueuedRead[]) => {
    let open = false;
    let retry: QueuedRead | undefined;
    try {
      await connection.unsafe("begin");
      open = true;
      const results = await connection.batch([
        connection.unsafe(PER_REQUEST_STATEMENT_TIMEOUT_LOCAL),
        ...group.map(
          (read) => read.statement(connection) as unknown as postgres.PendingQuery<postgres.Row[]>,
        ),
        connection.unsafe("commit"),
      ]);
      group.forEach((read, i) => read.resolve(results[i + 1]));
    } catch (error) {
      const at = (error as { index?: number }).index;
      if (open && at !== group.length + 1) {
        try {
          await connection.unsafe("rollback");
        } catch {
          // As in runReservedStatement: the original error is the outcome.
        }
      }
      const [leader] = group;
      const culprit = (at !== undefined && group[at - 1]) || leader;
      culprit?.reject(error);
      // The leader's own lease request is this lease, so it runs again here,
      // first, as it would have alone. The others still have theirs queued.
      if (leader !== culprit) retry = leader;
      const rest = group.filter((read) => read !== culprit && read !== leader);
      for (const read of rest) {
        if (read.refused) read.reject(read.refused.error);
        else read.served = false;
      }
      waiting = [...rest.filter((read) => !read.served), ...waiting];
    }
    if (retry) {
      await runReservedStatement(connection, retry.text, retry.statement).then(
        retry.resolve,
        retry.reject,
      );
    } else connection.release();
  };
  return {
    /** Call before any other operation that takes this client's lease. */
    fence: () => {
      fence++;
    },
    read: <T>(text: string, statement: (connection: BoundConnection) => PromiseLike<T>) =>
      new Promise<T>((resolve, reject) => {
        const self: QueuedRead = {
          text,
          statement,
          resolve: resolve as (value: unknown) => void,
          reject,
          fence,
          served: false,
        };
        waiting.push(self);
        reserve().then(
          (connection) => {
            if (self.served) {
              connection.release();
              return;
            }
            const group = waiting.filter((read) => read.fence === self.fence);
            for (const read of group) read.served = true;
            waiting = waiting.filter((read) => !read.served);
            if (group.length === 1) {
              void runReservedStatement(connection, text, statement).then(resolve, reject);
            } else {
              void runGroup(connection, group);
            }
          },
          (error: unknown) => {
            self.refused = { error };
            if (self.served) return;
            self.served = true;
            waiting = waiting.filter((read) => read !== self);
            reject(error);
          },
        );
      }),
  };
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
