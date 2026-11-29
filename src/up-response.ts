import postgres from "postgres";
import { databaseUrl } from "./db/connection";
import type { Env } from "./env";
import { pgQueueDepth } from "./jobs/postgres";
import {
  configReadiness,
  revisionReadiness,
  upBody,
  upHttpStatus,
  withHealthReadTimeout,
} from "./up";

// `GET /up` — session-free DB/schema and secret-presence readiness plus the
// existing queue signal. A missing required secret, DB/ledger failure or
// pending web migrations answers 503; queue-only degraded
// or unknown remains 200. `no-store` so a monitor never reads a stale response.
// Test seam: QUEUE_DEPTH_STORE injects a Sql double; production bindings never
// set it (same pattern as SESSION_STORE/ROSTER_STORE above).
type EnvWithDepth = Env & { QUEUE_DEPTH_STORE?: ReturnType<typeof postgres> };

export async function readinessResponse(
  env: Env,
  waitUntil: (work: Promise<void>) => void,
): Promise<Response> {
  const injected = (env as EnvWithDepth).QUEUE_DEPTH_STORE;
  // Readiness and the queue slice both read the database the web stores and
  // the queue producers/consumer select: explicit DATABASE_URL wins, DB only
  // when absent, never as a retry after a failed connection.
  const url = databaseUrl(env);
  const owned = new Set<ReturnType<typeof postgres>>();
  const connect = (target: string | undefined, max: number) => {
    if (injected) return injected;
    if (!target) return null;
    try {
      const client = postgres(target, {
        max,
        idle_timeout: 10,
        connect_timeout: 3,
        fetch_types: false,
      });
      owned.add(client);
      return client;
    } catch (err) {
      console.warn("Health check could not build the database client.", {
        exception: err instanceof Error ? err.name : typeof err,
      });
      return null;
    }
  };
  try {
    // Two slots on the one client: the queue read cannot starve the DB read.
    const sql = connect(url, 2);
    const body = await upBody(
      sql ? () => withHealthReadTimeout(sql, pgQueueDepth) : null,
      sql,
      configReadiness(env),
    );
    // Informational only: the revision never moves the status code.
    return Response.json(
      { ...body, ...revisionReadiness(env.CF_VERSION_METADATA) },
      {
        status: upHttpStatus(body),
        headers: { "cache-control": "no-store", "x-two-origin": "two-web-next" },
      },
    );
  } finally {
    // Close request-owned clients without waiting to drain. Transaction-local
    // server limits bound active queries; disconnect alone is not cancellation.
    // An injected client owns its own lifecycle.
    for (const sql of owned) {
      const closed = sql.end({ timeout: 0 }).catch(() => {});
      try {
        waitUntil(closed);
      } catch {
        void closed;
      }
    }
  }
}
