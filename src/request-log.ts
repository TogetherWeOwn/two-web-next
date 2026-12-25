import type { Context, Next } from "hono";

import { observeHttpRequest, requestReference, setObservedRoute } from "./http/request-observation";
import { selectRouteLabel } from "./http/route-labels";
import { currentReleaseFields, setReleaseMetadata, type VersionMetadata } from "./release-tag";
import { STAGING_APP_URL } from "./qa";

export { newRequestId, safeRequestId } from "./http/request-log";
export { requestReference, setObservedRoute } from "./http/request-observation";

const CALENDAR_PHASES = [
  "public_read_guard",
  "calendar_model",
  "canonical_read",
  "discord_snapshot",
  "discord_dedupe",
  "render_cache",
] as const;
export type Phase = (typeof CALENDAR_PHASES)[number];
export type CalendarPhaseRecorder = {
  measure<T>(name: string, work: () => T | Promise<T>): Promise<T>;
  snapshot(): Partial<Record<Phase, number>>;
};

export function createCalendarPhaseRecorder(now: () => number): CalendarPhaseRecorder {
  const times: Partial<Record<Phase, number>> = {};
  const reading = () => {
    try {
      const value = now();
      return Number.isFinite(value) ? value : undefined;
    } catch {
      return undefined;
    }
  };
  return {
    async measure<T>(name: string, work: () => T | Promise<T>): Promise<T> {
      if (!CALENDAR_PHASES.includes(name as Phase)) return work();
      const start = reading();
      try {
        return await work();
      } finally {
        const end = reading();
        if (start !== undefined && end !== undefined) {
          const elapsed = end - start;
          if (Number.isFinite(elapsed) && elapsed >= 0) times[name as Phase] = elapsed;
        }
      }
    },
    snapshot: () => ({ ...times }),
  };
}

declare module "hono" {
  interface ContextVariableMap {
    requestId: string;
    calendarPhaseRecorder: CalendarPhaseRecorder | undefined;
  }
}

export function requestRoute(c: {
  req: { matchedRoutes?: readonly { path: string }[]; routeIndex?: number };
}): string {
  return selectRouteLabel(
    (c.req.matchedRoutes ?? []).map((route) => route.path),
    c.req.routeIndex ?? -1,
  );
}

export async function requestLog(c: Context, next: Next): Promise<void> {
  const metadata = (c.env as { CF_VERSION_METADATA?: VersionMetadata } | undefined)
    ?.CF_VERSION_METADATA;
  await observeHttpRequest(c.req.raw, metadata, () => logHono(c, next));
}

async function logHono(c: Context, next: Next): Promise<Response> {
  const started = performance.now();
  // Hono may replace c.req.raw while buffering an upload.
  const originalRequest = c.req.raw;
  const requestId = requestReference(originalRequest);
  c.set("requestId", requestId);
  if (
    (c.env as { APP_URL?: unknown } | undefined)?.APP_URL === STAGING_APP_URL &&
    c.req.method === "GET" &&
    c.req.path === "/events"
  ) {
    c.set(
      "calendarPhaseRecorder",
      createCalendarPhaseRecorder(() => performance.now()),
    );
  }
  setReleaseMetadata(
    (c.env as { CF_VERSION_METADATA?: { tag?: unknown } } | undefined)?.CF_VERSION_METADATA,
  );
  // Hono handles downstream exceptions before next resolves. Run this wrapper
  // outermost so downstream response replacements are included in the status.
  // Source: https://hono.dev/docs/guides/middleware#execution-order
  await next();
  c.header("x-request-id", requestId);
  writeHttpRequestLog(
    originalRequest,
    requestId,
    requestRoute(c),
    c.res.status,
    started,
    c.get("calendarPhaseRecorder"),
  );
  return c.res;
}

export function writeHttpRequestLog(
  request: Request,
  requestId: string,
  route: string,
  status: number,
  started: number,
  phases?: CalendarPhaseRecorder,
): void {
  if (setObservedRoute(request, route, phases?.snapshot())) return;
  const colo = (request.cf as { colo?: unknown } | undefined)?.colo;
  console.log(
    JSON.stringify({
      event: "http.request",
      request_id: requestId,
      method: request.method,
      route,
      status,
      duration_ms: Math.max(0, Math.round((performance.now() - started) * 100) / 100),
      colo: typeof colo === "string" && /^[A-Z]{3}$/.test(colo) ? colo : null,
      error_class: null,
      ...currentReleaseFields(),
      ...(phases ? { calendar_phase_ms: phases.snapshot() } : {}),
    }),
  );
}
