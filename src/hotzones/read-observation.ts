import {
  durationSince,
  setObservedHotzonesRead,
  type HotzonesReadObservation,
} from "../http/request-observation";

type Measure = <T>(
  phase: keyof HotzonesReadObservation["phase_ms"],
  work: () => Promise<T>,
) => Promise<T>;

/** Time the index reads and the response's fail-open wait for the board view. */
export async function observeHotzonesRead<T>(work: (measure: Measure) => Promise<T>): Promise<T> {
  const phase_ms: HotzonesReadObservation["phase_ms"] = {};
  const measure: Measure = async (phase, run) => {
    const started = performance.now();
    try {
      return await run();
    } finally {
      const elapsed = durationSince(started);
      if (Number.isFinite(elapsed)) phase_ms[phase] = Math.min(elapsed, 60_000);
    }
  };

  let outcome: HotzonesReadObservation["outcome"] = "failed";
  try {
    const result = await work(measure);
    outcome = "completed";
    return result;
  } finally {
    setObservedHotzonesRead({ outcome, phase_ms });
  }
}
