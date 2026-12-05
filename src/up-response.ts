import postgres from "postgres";
import { databaseUrl } from "./db/connection";
import type { Env } from "./env";
import { durationSince, requestReference } from "./http/request-observation";
import { pgQueueDepth } from "./jobs/postgres";
import {
  configReadiness,
  revisionReadiness,
  upBody,
  upHttpStatus,
  withHealthReadTimeout,
} from "./up";

export const KIT_UP_ROUTE = {
  method: "GET",
  path: "/up",
  enabled: true,
  reads: "public",
} as const;

// Tests can inject a client and keep ownership of its lifecycle.
type EnvWithDepth = Env & { QUEUE_DEPTH_STORE?: ReturnType<typeof postgres> };

function connectReadiness(env: Env) {
  const url = databaseUrl(env);
  if (!url) return null;
  try {
    // Two slots keep the queue read from starving the DB read.
    return postgres(url, { max: 2, idle_timeout: 10, connect_timeout: 3, fetch_types: false });
  } catch (err) {
    console.warn("Health check could not build the database client.", {
      exception: err instanceof Error ? err.name : typeof err,
    });
    return null;
  }
}

export async function readinessResponse(
  env: Env,
  waitUntil: (work: Promise<void>) => void,
): Promise<Response> {
  const injected = (env as EnvWithDepth).QUEUE_DEPTH_STORE;
  const owned = injected ? null : connectReadiness(env);
  const sql = injected ?? owned;
  try {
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
    if (owned) {
      const closed = owned.end({ timeout: 0 }).catch(() => {});
      try {
        waitUntil(closed);
      } catch {
        void closed;
      }
    }
  }
}

/** Record one readiness span in Workers Logs, where the request log already lives. */
export async function kitReadinessResponse(
  request: Request,
  env: Env,
  waitUntil: (work: Promise<void>) => void,
): Promise<Response> {
  const started = performance.now();
  const requestId = requestReference(request);
  let outcome: "ok" | "unavailable" | "error" = "error";
  try {
    const response = await readinessResponse(env, waitUntil);
    outcome = response.ok ? "ok" : "unavailable";
    return response;
  } finally {
    console.log(
      JSON.stringify({
        event: "health.span",
        route: KIT_UP_ROUTE.path,
        request_id: requestId,
        duration_ms: durationSince(started),
        outcome,
      }),
    );
  }
}
