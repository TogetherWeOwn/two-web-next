import type postgres from "postgres";
import { SESSION_ABSOLUTE_MAX_AGE_SECONDS } from "../sessions";
import {
  LEDGER_DB_LOCK_TIMEOUT_MS,
  LEDGER_DB_TIMEOUT_MS,
  PRUNE_DELETE_BATCH_SIZE,
} from "./constants";
import type { SingleFlight } from "./cron";
import type {
  AgePrunedTable,
  PruneStores,
  QueueLedger,
  SessionSweeper,
  TxClient,
  UniqueLock,
} from "./types";

type Sql = ReturnType<typeof postgres>;

// Match the scheduled reconcile prepare budget: Postgres cancels a blocked
// lock or slow statement, rather than leaving SQL running after a JS timeout.
const PRUNE_DB_TIMEOUT_MS = 5000;

/**
 * Transaction-scoped advisory lock: released on commit/rollback/disconnect,
 * so a crashed run never wedges the job. The body runs INSIDE the reserved
 * transaction on that same connection (`fn(tx)`): the pool is `max: 1`, so a
 * body query on the outer pool would wait for the connection this transaction
 * holds and hang until the worker limit kills it.
 */
export function pgSingleFlight(sql: Sql): SingleFlight {
  return async (name, fn) => {
    let ran = false;
    await sql.begin(async (tx) => {
      const [row] = await tx`select pg_try_advisory_xact_lock(hashtextextended(${name}, 0)) as got`;
      if (!row?.got) return;
      ran = true;
      await fn(tx as unknown as TxClient);
    });
    return ran;
  };
}

/**
 * The recorded written decisions on deleting unconfirmed alert addresses.
 * `stopped` overrides both grants. The first grant ends once that run is
 * verified, and only the separate recurring grant allows later passes. A
 * recurring grant recorded before then contradicts the first and allows nothing.
 */
export interface AddressExpiryDecisions {
  stopped: boolean;
  firstRun: "not-granted" | "granted" | "verified";
  recurringGranted: boolean;
}

const mayExpireAddresses = (decisions: AddressExpiryDecisions | undefined): boolean =>
  decisions?.stopped === false &&
  ((decisions.firstRun === "granted" && decisions.recurringGranted === false) ||
    (decisions.firstRun === "verified" && decisions.recurringGranted === true));

export function pgPruneStores(
  sql: TxClient | Sql,
  {
    reviewRetention = false,
    accountRetention = false,
    addressExpiry,
    reportCommittedWork,
  }: {
    reviewRetention?: boolean;
    accountRetention?: boolean;
    /** Runs in every batch's transaction. `accountRetention` never stands in for it. */
    addressExpiry?: (client: TxClient | Sql) => Promise<AddressExpiryDecisions | undefined>;
    reportCommittedWork?: () => void;
  } = {},
): PruneStores {
  // Table names cannot be parameterized in postgres.js tagged templates, so
  // each age-pruned table gets its own static statement (same MassPrunable
  // shape as legacy: `... where <age column> < ${cutoff}`).
  // Append-only audit rows (drizzle/1018): the database refuses to delete one
  // unless it is strictly older than 90 days by its own clock. A caller clock
  // running ahead must skip, not raise on, the rows in between.
  //
  // Each table drain gets one savepoint, bounding subtransaction XIDs even
  // for a backlog of many batches. The raw operation passed to `isolate`
  // uses the savepoint's client, so a late failure rolls back every batch of
  // that table and postgres.js does not mark the outer flight as failed.
  // Direct single-statement callers still get their own isolation boundary.
  // Pool callers use a short transaction PER statement, including the separate
  // unique-lock sweep: each batch commits and releases lease rows before the
  // flight ends. Never wrap a pool's whole drain in one transaction.
  const candidate = sql as unknown as {
    savepoint?: <T>(fn: (client: TxClient | Sql) => Promise<T>) => Promise<T>;
    begin: <T>(fn: (client: TxClient | Sql) => Promise<T>) => Promise<T>;
  };
  const bounded = async <T>(
    client: TxClient | Sql,
    work: (client: TxClient | Sql) => Promise<T>,
  ): Promise<T> => {
    const [previous] = await client`select current_setting('lock_timeout') as lock,
      current_setting('statement_timeout') as statement`;
    await client`select set_config('lock_timeout', ${`${PRUNE_DB_TIMEOUT_MS}ms`}, true),
      set_config('statement_timeout', ${`${PRUNE_DB_TIMEOUT_MS}ms`}, true)`;
    const result = await work(client);
    // Successful savepoints do not undo SET LOCAL. Restore the enclosing
    // transaction's settings before yielding to siblings. On failure, let the
    // savepoint/transaction rollback restore them; SQL in an aborted scope
    // would only mask the original cancellation with 25P02.
    await client`select set_config('lock_timeout', ${previous.lock}, true),
      set_config('statement_timeout', ${previous.statement}, true)`;
    return result;
  };
  const withBoundary = <T>(work: (client: TxClient | Sql) => Promise<T>): Promise<T> => {
    if (typeof candidate.savepoint === "function")
      return candidate.savepoint((client) => bounded(client, work));
    return candidate.begin((client) => bounded(client, work));
  };
  const runBatch = async (work: (client: TxClient | Sql) => Promise<number>): Promise<number> => {
    const count = await withBoundary(work);
    if (count > 0 && typeof candidate.savepoint !== "function") reportCommittedWork?.();
    return count;
  };
  const ageTable = (
    statement: (client: TxClient | Sql, at: Date) => Promise<number>,
  ): AgePrunedTable => ({
    pruneOlderThan: (at) => runBatch((client) => statement(client, at)),
    isolate:
      typeof candidate.savepoint === "function"
        ? (work) => withBoundary((client) => work((at) => statement(client, at)))
        : undefined,
  });
  // These batches hold shared locks on sign-in dates. Release them well
  // inside the five-second login budget if another owner's deletion stalls.
  const accountTable = (statement: Parameters<typeof ageTable>[0]) =>
    ageTable(async (client, at) => {
      await client`select set_config('lock_timeout', '500ms', true),
        set_config('statement_timeout', '2s', true)`;
      return statement(client, at);
    });
  const expiryTable = (
    statement: (client: TxClient | Sql, at: Date) => Promise<number>,
  ): SessionSweeper => ({
    sweepExpired: (at) => runBatch((client) => statement(client, at)),
    isolate:
      typeof candidate.savepoint === "function"
        ? (work) => withBoundary((client) => work((at) => statement(client, at)))
        : undefined,
  });
  const agentEventAudits = ageTable(
    async (client, cutoff) =>
      (
        await client`delete from agent_event_audits where id in (
          select id from agent_event_audits where created_at < ${cutoff}
            and created_at < clock_timestamp() - interval '2160 hours'
          order by id limit ${PRUNE_DELETE_BATCH_SIZE}
        ) returning 1`
      ).length,
  );
  const accessLog = ageTable(
    async (client, cutoff) =>
      (
        await client`delete from member_data_access_logs where id in (
          select id from member_data_access_logs where occurred_at < ${cutoff}
            and occurred_at < clock_timestamp() - interval '2160 hours'
          order by id limit ${PRUNE_DELETE_BATCH_SIZE}
        ) returning 1`
      ).length,
  );
  const joinAttempts = ageTable(
    async (client, cutoff) =>
      (
        await client`delete from join_attempts where id in (
          select id from join_attempts where created_at < ${cutoff}
          order by id limit ${PRUNE_DELETE_BATCH_SIZE}
          for update skip locked
        ) returning 1`
      ).length,
  );
  const idempotencyKeys = ageTable(
    async (client, cutoff) =>
      (
        await client`delete from agent_event_idempotency_keys where id in (
          select id from agent_event_idempotency_keys where created_at < ${cutoff}
          order by id limit ${PRUNE_DELETE_BATCH_SIZE}
        ) returning 1`
      ).length,
  );
  const searchLog = ageTable(
    async (client, cutoff) =>
      (
        await client`delete from event_search_logs where id in (
          select id from event_search_logs where occurred_at < ${cutoff}
          order by id limit ${PRUNE_DELETE_BATCH_SIZE}
        ) returning 1`
      ).length,
  );
  const boardViews = ageTable(
    async (client, cutoff) =>
      (
        await client`delete from board_view_logs where id in (
          select id from board_view_logs where occurred_at < ${cutoff}
          order by id limit ${PRUNE_DELETE_BATCH_SIZE}
        ) returning 1`
      ).length,
  );
  const sessions = expiryTable(async (client, now) => {
    const ageCutoff = new Date(now.getTime() - SESSION_ABSOLUTE_MAX_AGE_SECONDS * 1000);
    const live = await client`delete from web_sessions where token_hash in (
        select token_hash from web_sessions
        where (expires_at <= ${now} and expires_at <= clock_timestamp())
          or (created_at <= ${ageCutoff}
            and created_at <= clock_timestamp() - make_interval(secs => ${SESSION_ABSOLUTE_MAX_AGE_SECONDS}))
        order by token_hash limit ${PRUNE_DELETE_BATCH_SIZE}
        for update skip locked
      ) returning 1`;
    const remaining = PRUNE_DELETE_BATCH_SIZE - live.length;
    if (remaining <= 0) return live.length;
    const grace = await client`delete from web_session_grace where predecessor_hash in (
        select predecessor_hash from web_session_grace
        where (grace_expires_at <= ${now} and grace_expires_at <= clock_timestamp())
          or (expires_at <= ${now} and expires_at <= clock_timestamp())
        order by predecessor_hash limit ${remaining}
        for update skip locked
      ) returning 1`;
    return live.length + grace.length;
  });
  const jobUniqueLocks = expiryTable(
    async (client, now) =>
      (
        await client`delete from job_unique_locks where expires_at <= ${now}
          and expires_at <= clock_timestamp() and key in (
          select key from job_unique_locks where expires_at <= ${now}
            and expires_at <= clock_timestamp()
          order by key limit ${PRUNE_DELETE_BATCH_SIZE}
          for update skip locked
        ) returning 1`
      ).length,
  );
  return {
    agentEventAudits,
    accessLog,
    joinAttempts,
    idempotencyKeys,
    searchLog,
    boardViews,
    sessions,
    jobUniqueLocks,
    ...(accountRetention && {
      // Edition saves lock the owner. The app has no UPDATE grant to lock
      // edition rows, so concurrent deletes use the bounded account timeout.
      memberGameLists: accountTable(async (client, cutoff) => {
        const [result] = await client`with cutoff as (
          select least(${cutoff}::timestamptz,
            ((statement_timestamp() at time zone 'UTC') - interval '12 months') at time zone 'UTC'
          ) as at, started_at
          from account_retention_start where singleton and interrupted_at is null
        ), expired as materialized (
          select l.member_id, l.igdb_id, l.list
          from member_game_lists l join users u on u.id = l.member_id
          join account_retention r on r.user_id = u.id cross join cutoff
          where cutoff.started_at < cutoff.at and r.protected_at < cutoff.at
            and l.added_at < cutoff.at
            and (l.alert_set_at is null or l.alert_set_at < cutoff.at)
            and (l.list = 'wishlist' or coalesce(l.alert_set_at, l.alert_added_at) is not null)
            and not exists (
              select 1 from web_sessions s where s.user_id = u.id
                and s.created_at >= cutoff.at
            )
          order by l.member_id, l.igdb_id limit ${PRUNE_DELETE_BATCH_SIZE}
          for no key update of l skip locked for share of u, r skip locked
        ), removed as (
          delete from member_game_lists l using expired e
          where l.member_id = e.member_id and l.igdb_id = e.igdb_id and e.list = 'wishlist'
          returning 1
        ), cleared as (
          update member_game_lists l set alert_below_cents = null, alert_set_at = null,
            alert_added_at = null, alert_email = false, alert_discord = false
          from expired e where l.member_id = e.member_id and l.igdb_id = e.igdb_id
            and e.list = 'ignored'
          returning 1
        ), expired_editions as materialized (
          select e.member_id, e.igdb_id, e.store, e.product_id, e.region
          from member_game_editions e join users u on u.id = e.member_id
          join account_retention r on r.user_id = u.id cross join cutoff
          where cutoff.started_at < cutoff.at and r.protected_at < cutoff.at
            and e.added_at < cutoff.at
            and not exists (
              select 1 from web_sessions s where s.user_id = u.id
                and s.created_at >= cutoff.at
            )
          order by e.member_id, e.igdb_id, e.store, e.product_id, e.region
          limit (${PRUNE_DELETE_BATCH_SIZE} - (select count(*) from expired))
          for share of u, r skip locked
        ), removed_editions as (
          delete from member_game_editions
          where (member_id, igdb_id, store, product_id, region) in (
            select member_id, igdb_id, store, product_id, region from expired_editions
          )
          returning 1
        )
        select (select count(*) from removed) + (select count(*) from cleared)
          + (select count(*) from removed_editions) as count`;
        return Number(result.count);
      }),
    }),
    ...((accountRetention || addressExpiry) && {
      memberAlertEmails: accountTable(async (client, cutoff) => {
        const expireUnconfirmed = mayExpireAddresses(await addressExpiry?.(client));
        return (
          await client`delete from member_alert_emails where member_id in (
          select e.member_id from member_alert_emails e join users u on u.id = e.member_id
          cross join lateral (select least(${cutoff}::timestamptz,
            ((statement_timestamp() at time zone 'UTC') - interval '12 months') at time zone 'UTC'
          ) as at) cutoff
          where (${expireUnconfirmed}::boolean and e.confirmed_at is null and e.expires_at <= statement_timestamp())
            or (${accountRetention}::boolean and e.confirmed_at < cutoff.at
              and exists (
                select 1 from account_retention r cross join account_retention_start t
                where r.user_id = u.id and r.protected_at < cutoff.at
                  and t.singleton and t.interrupted_at is null and t.started_at < cutoff.at
                for share of r skip locked
              )
              and not exists (
                select 1 from web_sessions s where s.user_id = u.id and s.created_at >= cutoff.at
              ))
          order by e.member_id limit ${PRUNE_DELETE_BATCH_SIZE}
          for no key update of e skip locked for share of u skip locked
        ) returning 1`
        ).length;
      }),
    }),
    ...(reviewRetention && {
      reviewRetention: {
        hiddenReviews: ageTable(
          async (client, cutoff) =>
            (
              await client`with cutoff as (
              select least(${cutoff}::timestamptz,
                ((statement_timestamp() at time zone 'UTC') - interval '36 months') at time zone 'UTC'
              ) as at
            )
            delete from game_reviews
            where status = 'hidden' and updated_at < (select at from cutoff) and id in (
              select id from game_reviews
              where status = 'hidden' and updated_at < (select at from cutoff)
              order by updated_at, id limit ${PRUNE_DELETE_BATCH_SIZE}
              for update skip locked
            ) returning 1`
            ).length,
        ),
        // The reports table grants no UPDATE, which SELECT FOR UPDATE requires.
        // Contention uses the existing timeout and per-table savepoint.
        undecidedReviewReports: ageTable(
          async (client, cutoff) =>
            (
              await client`with cutoff as (
              select least(${cutoff}::timestamptz,
                ((statement_timestamp() at time zone 'UTC') - interval '36 months') at time zone 'UTC'
              ) as at
            )
            delete from game_review_reports where created_at < (select at from cutoff)
            and (review_id, reporter_id) in (
              select review_id, reporter_id from game_review_reports
              where created_at < (select at from cutoff)
              order by created_at, review_id, reporter_id limit ${PRUNE_DELETE_BATCH_SIZE}
            ) returning 1`
            ).length,
        ),
        reviewDecisions: ageTable(async (client, cutoff) => {
          const [result] =
            await client`select prune_game_review_decisions(${cutoff}::timestamptz) as count`;
          return Number(result.count);
        }),
      },
    }),
  };
}

/**
 * Server-side bound for queue-ledger and unique-lock statements, the same
 * posture as `failSync`: the consumer races these waits client-side at the
 * `LEDGER_DB_TIMEOUT_MS` bound, but a `Promise.race` only stops the wait —
 * Postgres must cancel a wedged statement to free the `max: 1` pool
 * connection for the next message. The timeouts are applied via
 * `set_config(..., true)` inside a transaction (or a savepoint on a caller's
 * transaction client) so they expire with that scope and never leak onto the
 * pooled connection's next user. A cancellation surfaces as the driver's
 * `57014`/`55P03` error to the existing catch/retry paths; nothing is
 * swallowed here.
 */
async function withLedgerTimeout<T>(
  sql: TxClient | Sql,
  work: (client: TxClient | Sql) => Promise<T>,
): Promise<T> {
  const candidate = sql as unknown as {
    savepoint?: <R>(fn: (client: TxClient | Sql) => Promise<R>) => Promise<R>;
    begin?: <R>(fn: (client: TxClient | Sql) => Promise<R>) => Promise<R>;
  };
  const bounded = async (client: TxClient | Sql): Promise<T> => {
    await client`select set_config('lock_timeout', ${`${LEDGER_DB_LOCK_TIMEOUT_MS}ms`}, true),
      set_config('statement_timeout', ${`${LEDGER_DB_TIMEOUT_MS}ms`}, true)`;
    return work(client);
  };
  if (typeof candidate.savepoint === "function") {
    const [previous] = await sql`select current_setting('lock_timeout') as lock,
      current_setting('statement_timeout') as statement`;
    return candidate.savepoint(async (client) => {
      const result = await bounded(client);
      // Successful savepoints do not undo SET LOCAL. Restore the enclosing
      // transaction's settings before yielding to siblings. On failure, let
      // the savepoint rollback restore them; SQL in an aborted scope would
      // only mask the original cancellation with 25P02.
      await client`select set_config('lock_timeout', ${previous.lock}, true),
        set_config('statement_timeout', ${previous.statement}, true)`;
      return result;
    });
  }
  if (typeof candidate.begin === "function") return candidate.begin(bounded);
  // Tag-only client doubles have no transaction scope to bound; real
  // postgres.js pools always provide begin() and transaction clients
  // savepoint(). Keep the legacy bare path for those doubles only.
  return work(sql);
}

/**
 * ShouldBeUnique TTL uses acquisition time, not transaction-start `now()`.
 * https://www.postgresql.org/docs/current/functions-datetime.html#FUNCTIONS-DATETIME-CURRENT
 * Atomic: one upsert that only wins over expired rows.
 */
export function pgUniqueLock(sql: TxClient | Sql): UniqueLock {
  return {
    async acquire(key, ttlSeconds) {
      const leaseToken = crypto.randomUUID();
      return withLedgerTimeout(sql, async (client) => {
        const rows = await client`
          insert into job_unique_locks (key, expires_at, owner_token)
          values (${key}, clock_timestamp() + make_interval(secs => ${ttlSeconds}), ${leaseToken}::uuid)
          on conflict (key) do update set
            expires_at = clock_timestamp() + make_interval(secs => ${ttlSeconds}),
            owner_token = excluded.owner_token
            where job_unique_locks.expires_at < clock_timestamp()
          returning owner_token`;
        return rows[0]?.owner_token ?? null;
      });
    },
    async release(key, leaseToken) {
      await withLedgerTimeout(sql, async (client) => {
        await client`delete from job_unique_locks where key = ${key} and owner_token = ${leaseToken}::uuid`;
      });
    },
  };
}

export async function stampQueueFailure(
  tx: TxClient,
  jobId: string,
  kind: string,
  key: string | null,
  reason: string,
): Promise<void | "duplicate"> {
  // After locking, a separate READ COMMITTED statement sees any earlier insert.
  await tx`select pg_advisory_xact_lock(hashtextextended('queue-failed:' || ${jobId}::uuid::text, 0))`;
  const inserted = await tx`
    insert into queue_failed_jobs (job_id, kind, key, reason)
    select ${jobId}::uuid, ${kind}, ${key}, ${reason.slice(0, 2000)}
    where not exists (select 1 from queue_failed_jobs where job_id = ${jobId}::uuid)`;
  await tx`delete from queue_jobs where job_id = ${jobId}::uuid`;
  if (inserted.count === 0) return "duplicate";
}

export async function deleteQueueJob(client: TxClient, jobId: string): Promise<void> {
  await client`delete from queue_jobs where job_id = ${jobId}::uuid`;
}

/**
 * N3 (TOG-9895): the Postgres side of the queue ledger. Cloudflare Queues is the
 * transport and exposes no depth API, so this ledger is the `jobs` table of the
 * port — the rows `pgQueueDepth` counts for GET /up. Dispatch writes through
 * `trackingQueue`; the consumer calls the rest.
 */
export function pgQueueLedger(sql: Sql): QueueLedger {
  return {
    async enqueued({ jobId, kind, key, availableAt }) {
      await withLedgerTimeout(sql, async (client) => {
        await client`
          insert into queue_jobs (job_id, kind, key, available_at)
          values (${jobId}::uuid, ${kind}, ${key}, ${availableAt})`;
      });
    },
    async reserved(jobId) {
      await withLedgerTimeout(sql, async (client) => {
        await client`update queue_jobs set reserved_at = statement_timestamp() where job_id = ${jobId}::uuid`;
      });
    },
    async released(jobId, availableAt) {
      await withLedgerTimeout(sql, async (client) => {
        await client`
          update queue_jobs set reserved_at = null, available_at = ${availableAt}
          where job_id = ${jobId}::uuid`;
      });
    },
    async dequeued(jobId) {
      await withLedgerTimeout(sql, (client) => deleteQueueJob(client, jobId));
    },
    async failed(jobId, kind, key, reason) {
      return sql.begin("isolation level read committed", async (tx) => {
        await tx`select set_config('lock_timeout', ${`${LEDGER_DB_LOCK_TIMEOUT_MS}ms`}, true), set_config('statement_timeout', ${`${LEDGER_DB_TIMEOUT_MS}ms`}, true)`;
        return stampQueueFailure(tx as unknown as TxClient, jobId, kind, key, reason);
      });
    },
  };
}

export type QueueDepth = {
  pending: number;
  delayed: number;
  reserved: number;
  total: number;
  failed: number;
  oldestPendingAgeSeconds: number | null;
  oldestReadyWaitAgeSeconds: number | null;
};

export async function pgQueueDepth(sql: Sql | postgres.TransactionSql): Promise<QueueDepth> {
  // Health setup precedes this statement inside a transaction. now() would
  // freeze availability at BEGIN; use one measurement-time clock instead.
  // Ready-wait starts at current available_at, not created_at (retries keep it).
  // Preserve fractional seconds so strict age tripwires never round up/down.
  // https://www.postgresql.org/docs/current/functions-datetime.html#FUNCTIONS-DATETIME-CURRENT
  const [row] = await sql`
    select
      count(*) filter (where available_at <= statement_timestamp() and reserved_at is null)::int as pending,
      count(*) filter (where available_at > statement_timestamp())::int as delayed,
      count(*) filter (where reserved_at is not null)::int as reserved,
      count(*)::int as total,
      (select count(*)::int from queue_failed_jobs) as failed,
      extract(epoch from statement_timestamp() - (min(created_at) filter (where available_at <= statement_timestamp() and reserved_at is null)))::int
        as oldest_pending_age_seconds,
      extract(epoch from statement_timestamp() - (min(available_at) filter (where available_at <= statement_timestamp() and reserved_at is null)))::double precision
        as oldest_ready_wait_age_seconds
    from queue_jobs`;
  if (!row) throw new Error("queue depth query returned no row");
  return {
    pending: row.pending,
    delayed: row.delayed,
    reserved: row.reserved,
    total: row.total,
    failed: row.failed,
    oldestPendingAgeSeconds: row.oldest_pending_age_seconds,
    oldestReadyWaitAgeSeconds: row.oldest_ready_wait_age_seconds,
  };
}
