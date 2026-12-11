import { twoMotionPollStaleAfter } from "../vendor/design-kit/tokens";

export function timeStaleAt(
  state: "upcoming" | "live" | "ended" | "cancelled",
  asOf: number,
  start: number,
  end?: number,
): number | null {
  if (state === "ended" || state === "cancelled") return null;
  if (!Number.isFinite(asOf) || !Number.isFinite(start)) return Number.NaN;
  if (state === "upcoming" && start <= asOf) return asOf;
  if (state === "live" && start > asOf) return asOf;
  if (state === "live" && end !== undefined && (!Number.isFinite(end) || end <= asOf)) return asOf;
  if (state === "upcoming" && start - asOf > 24 * 60 * 60 * 1000) return null;

  const boundaries = state === "upcoming" ? [start - 15 * 60 * 1000, start] : [end];
  return Math.min(
    asOf + twoMotionPollStaleAfter,
    ...boundaries.filter(
      (boundary): boundary is number =>
        typeof boundary === "number" && Number.isFinite(boundary) && boundary > asOf,
    ),
  );
}

export interface SnapshotClock {
  asOf: number;
  responseStart: number;
  snapshotAgeAtResponseStart: number | null;
  hydrationWall: number;
  hydrationMonotonic: number;
  previousNow: number;
}

export function snapshotNow(clock: SnapshotClock, wall: number, monotonic: number): number {
  const {
    asOf,
    responseStart,
    snapshotAgeAtResponseStart,
    hydrationWall,
    hydrationMonotonic,
    previousNow,
  } = clock;
  if (
    snapshotAgeAtResponseStart === null ||
    !Number.isFinite(snapshotAgeAtResponseStart) ||
    snapshotAgeAtResponseStart < 0 ||
    ![asOf, responseStart, hydrationWall, hydrationMonotonic, previousNow, wall, monotonic].every(
      Number.isFinite,
    ) ||
    wall < asOf ||
    hydrationWall < asOf ||
    responseStart < 0 ||
    hydrationMonotonic < responseStart ||
    monotonic < hydrationMonotonic
  ) {
    return Number.NaN;
  }
  return Math.max(
    previousNow,
    wall,
    hydrationWall + monotonic - hydrationMonotonic,
    asOf + snapshotAgeAtResponseStart + (monotonic - responseStart),
  );
}

export function timeSnapshotIsStale(staleAt: number, now: number): boolean {
  return !Number.isFinite(staleAt) || !Number.isFinite(now) || now >= staleAt;
}
