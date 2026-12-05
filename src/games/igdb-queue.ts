import type postgres from "postgres";
import { PER_REQUEST_STATEMENT_TIMEOUT_LOCAL } from "../db/connection";
import { IGDB_BATCH_SIZE, type IgdbBatch } from "./igdb";

const MIN_REQUEST_INTERVAL_MS = 250; // Four starts per second across workers.
const RESERVATION_SECONDS = 30; // Covers both bounded HTTP calls plus settlement.

type IgdbDrainResult = {
  outcome: "empty" | "blocked" | "hydrated" | "no_matches" | "rate_limited" | "deferred_failure";
  selected: number;
  hydrated: number;
  deferred: number;
};

export async function enqueueMissingGameDetails(sql: postgres.Sql) {
  await sql.begin(async (tx) => {
    await tx.unsafe(PER_REQUEST_STATEMENT_TIMEOUT_LOCAL);
    await tx`INSERT INTO igdb_sync_queue (igdb_id)
      SELECT g.igdb_id FROM games g
      WHERE g.allowlisted AND g.details IS NULL AND NOT EXISTS (
        SELECT 1 FROM igdb_sync_queue q WHERE q.igdb_id = g.igdb_id
      )
      ORDER BY g.igdb_id LIMIT ${IGDB_BATCH_SIZE}
      ON CONFLICT DO NOTHING`;
  });
}

function retryDelayMs(attempt: number, retryAfter: string | null, now: number, jitter: number) {
  const base = 60_000 * 2 ** Math.min(attempt, 8);
  const providerDelay =
    retryAfter === null
      ? 0
      : /^\d+$/.test(retryAfter)
        ? Number(retryAfter) * 1_000
        : Date.parse(retryAfter) - now;
  return Math.max(base + Math.floor((base * jitter) / 2), Math.min(providerDelay || 0, 86_400_000));
}

/** The committed reservation covers failed settlements. The transaction lock
 * fences concurrent drains even if the reservation expires mid-request. */
export async function drainIgdbQueue(
  sql: postgres.Sql,
  fetchBatch: (ids: readonly number[]) => Promise<IgdbBatch>,
  random = Math.random,
): Promise<IgdbDrainResult> {
  const idle = { selected: 0, hydrated: 0, deferred: 0 };
  const [lease] = await sql.begin(async (tx) => {
    await tx.unsafe(PER_REQUEST_STATEMENT_TIMEOUT_LOCAL);
    return tx<{ due: boolean; request_after: Date | null; consecutive_limits: number | null }[]>`
      WITH eligible AS (
        SELECT EXISTS (
          SELECT 1 FROM igdb_sync_queue q JOIN games g USING (igdb_id)
          WHERE q.available_at <= now() AND g.allowlisted AND (g.details IS NULL OR g.stale_at <= now())
        ) AS due
      ), reservation AS (
        UPDATE igdb_sync_state SET request_after =
          date_trunc('milliseconds', clock_timestamp()) + ${RESERVATION_SECONDS} * interval '1 second'
        WHERE singleton AND request_after <= clock_timestamp() AND (SELECT due FROM eligible)
        RETURNING request_after, consecutive_limits
      )
      SELECT due, request_after, consecutive_limits FROM eligible LEFT JOIN reservation ON true`;
  });
  if (!lease?.due) return { outcome: "empty", ...idle };
  const { request_after: requestAfter, consecutive_limits: consecutiveLimits } = lease;
  if (requestAfter === null || consecutiveLimits === null) return { outcome: "blocked", ...idle };

  return await sql.begin<IgdbDrainResult>(async (tx) => {
    await tx.unsafe(PER_REQUEST_STATEMENT_TIMEOUT_LOCAL);
    const [owner] = await tx`SELECT 1 FROM igdb_sync_state
      WHERE singleton AND request_after = ${requestAfter} AND request_after > clock_timestamp()
      FOR UPDATE`;
    if (!owner) return { outcome: "blocked", ...idle };

    const queued = await tx<{ igdb_id: number }[]>`
      SELECT q.igdb_id FROM igdb_sync_queue q JOIN games g USING (igdb_id)
      WHERE q.available_at <= now() AND g.allowlisted AND (g.details IS NULL OR g.stale_at <= now())
      ORDER BY q.available_at, q.igdb_id LIMIT ${IGDB_BATCH_SIZE} FOR NO KEY UPDATE OF g SKIP LOCKED`;
    if (!queued.length) return { outcome: "blocked", ...idle };

    const ids = queued.map(({ igdb_id }) => igdb_id);
    const selected = ids.length;
    try {
      return await tx.savepoint<IgdbDrainResult>(async (batchTx) => {
        const batch = await fetchBatch(ids);
        if ("retryAfter" in batch) {
          const delay = retryDelayMs(consecutiveLimits, batch.retryAfter, Date.now(), random());
          await batchTx`UPDATE igdb_sync_state SET
            request_after = clock_timestamp() + ${delay} * interval '1 millisecond',
            consecutive_limits = least(consecutive_limits + 1, 8) WHERE singleton`;
          return { outcome: "rate_limited", selected, hydrated: 0, deferred: 0 };
        }

        const hydratedIds = batch.games.map(({ igdb_id }) => igdb_id);
        const { count: hydrated } = await batchTx`
          UPDATE games g SET name = b.name, summary = b.summary, cover_url = b.cover_url,
            platforms = b.platforms, genres = b.genres, release_date = b.release_date,
            details = b.details, steam_app_id = b.steam_app_id,
            fetched_at = statement_timestamp(), stale_at = statement_timestamp() + interval '24 hours'
          FROM jsonb_to_recordset(${batchTx.json(batch.games)}) AS b(
            igdb_id integer, name text, summary text, cover_url text,
            platforms text[], genres text[], release_date date, details jsonb, steam_app_id bigint
          )
          WHERE g.igdb_id = b.igdb_id AND g.igdb_id = ANY(${ids}::integer[]) AND g.allowlisted`;
        await batchTx`DELETE FROM igdb_sync_queue WHERE igdb_id = ANY(${hydratedIds}::integer[])
          AND igdb_id = ANY(${ids}::integer[])`;
        // A missing upstream record retains any stale metadata and retries the next day.
        const { count: deferred } =
          await batchTx`UPDATE igdb_sync_queue SET available_at = clock_timestamp() + interval '24 hours'
          WHERE igdb_id = ANY(${ids}::integer[])`;
        await batchTx`UPDATE igdb_sync_state SET
          request_after = clock_timestamp() + ${MIN_REQUEST_INTERVAL_MS} * interval '1 millisecond',
          consecutive_limits = 0 WHERE singleton`;
        return { outcome: hydrated > 0 ? "hydrated" : "no_matches", selected, hydrated, deferred };
      });
    } catch {
      // Roll back any partial cache writes, then let later games advance.
      const { count: deferred } =
        await tx`UPDATE igdb_sync_queue SET available_at = clock_timestamp() + interval '1 hour'
        WHERE igdb_id = ANY(${ids}::integer[])`;
      await tx`UPDATE igdb_sync_state SET request_after = greatest(request_after,
        clock_timestamp() + ${MIN_REQUEST_INTERVAL_MS} * interval '1 millisecond') WHERE singleton`;
      return { outcome: "deferred_failure", selected, hydrated: 0, deferred };
    }
  });
}
