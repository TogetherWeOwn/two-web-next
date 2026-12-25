import { requestReference, setObservedRoute } from "./http/request-observation";

import { currentReleaseFields } from "./release-tag";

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
