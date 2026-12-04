export type ProbeOperation =
  | "probe.up"
  | "probe.home"
  | "probe.events"
  | "probe.join"
  | "probe.login";

export async function observeAlert<T extends { ok: boolean }>(
  log: (line: string) => void,
  operation: ProbeOperation | "notification.deliver",
  work: () => Promise<T>,
  deliveryId?: string,
): Promise<T> {
  const started = performance.now();
  let outcome: "ok" | "failed" = "failed";
  try {
    const result = await work();
    if (result.ok) outcome = "ok";
    return result;
  } finally {
    try {
      const elapsed = Math.round(performance.now() - started);
      log(
        JSON.stringify({
          event: "alerts.span",
          operation,
          outcome,
          duration_ms: Math.max(0, Math.min(elapsed, 60_000)),
          ...(deliveryId ? { delivery_id: deliveryId } : {}),
        }),
      );
    } catch {
      // Logging must preserve the probe or delivery verdict.
    }
  }
}
