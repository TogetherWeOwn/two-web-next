import { durationSince } from "../http/request-observation";
import { releaseFields, type VersionMetadata } from "../release-tag";

export type PruneOutcome = "completed" | "empty" | "skipped" | "capped" | "partial" | "failed";

export function logPruneOutcome(
  outcome: PruneOutcome,
  started: number,
  metadata: VersionMetadata,
): void {
  try {
    console.info(
      JSON.stringify({
        event: "jobs.prune.outcome",
        job: "model:prune",
        outcome,
        duration_ms: durationSince(started),
        ...releaseFields(metadata),
      }),
    );
  } catch {
    // Logging must preserve the handler's result and retry behavior.
  }
}

/** Record only the handler result. Individual job retries and failures have separate diagnostics. */
export async function observeJobsHandler(
  trigger: "queue" | "scheduled",
  metadata: VersionMetadata,
  work: () => Promise<void>,
): Promise<void> {
  const started = performance.now();
  let outcome: "resolved" | "rejected" = "rejected";
  try {
    await work();
    outcome = "resolved";
  } finally {
    try {
      console.info(
        JSON.stringify({
          event: "jobs.span",
          trigger,
          duration_ms: durationSince(started),
          outcome,
          ...releaseFields(metadata),
        }),
      );
    } catch {
      // Logging must preserve the handler's result and retry behavior.
    }
  }
}
