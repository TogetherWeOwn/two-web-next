import { sql } from "drizzle-orm";
import type { Db } from "../db/index";
import { isDatabaseQueryCancellation, isDatabaseUnavailable } from "../db/errors";
import { nonSensitiveRead } from "../member-reads";
import { joinFunnelStats } from "./reads";

export const FUNNEL_CACHE_TTL_MS = 60_000;
export const FUNNEL_READ_DEADLINE_MS = 1500;
export const FUNNEL_DB_TIMEOUT_MS = 400;

type Funnel = Record<string, number>;
type FunnelRead = (db: Db) => Promise<Funnel>;

let cache: { identity: unknown; value: Funnel; expiresAt: number } | undefined;
let nextFill = 0;
let publishedFill = 0;

/**
 * The aggregate runs in a transaction with transaction-scoped lock/statement
 * timeouts, so Postgres cancels a lock-blocked SELECT server-side instead of
 * the client deadline expiring while the query keeps the connection.
 */
async function funnelRead(db: Db): Promise<Funnel> {
  return db.transaction(async (tx) => {
    await nonSensitiveRead("timeouts", () =>
      tx.execute(
        sql`select set_config('lock_timeout', ${`${FUNNEL_DB_TIMEOUT_MS}ms`}, true), set_config('statement_timeout', ${`${FUNNEL_DB_TIMEOUT_MS}ms`}, true)`,
      ),
    );
    return joinFunnelStats(tx);
  });
}

export async function dashboardJoinFunnel(
  db: Db,
  identity: unknown,
  deadlineMs = FUNNEL_READ_DEADLINE_MS,
  read: FunnelRead = funnelRead,
): Promise<Funnel | undefined> {
  if (cache && cache.identity === identity && Date.now() < cache.expiresAt) return cache.value;
  const fill = ++nextFill;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = (async (): Promise<Funnel | undefined> => {
    try {
      return await read(db);
    } catch (err) {
      if (isDatabaseUnavailable(err) && !isDatabaseQueryCancellation(err)) throw err;
      return undefined;
    }
  })();
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), deadlineMs);
  });
  try {
    const value = await Promise.race([settled, deadline]);
    if (value === undefined) return undefined;
    if (fill > publishedFill) {
      publishedFill = fill;
      cache = { identity, value, expiresAt: Date.now() + FUNNEL_CACHE_TTL_MS };
    }
    return value;
  } finally {
    clearTimeout(timer);
  }
}
