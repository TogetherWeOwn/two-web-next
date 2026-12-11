import { JOIN_ATTEMPT_RETENTION_DAYS } from "./constants";

// First successful full-traffic smoke of the Privacy Policy v12 release.
// https://github.com/TogetherWeOwn/two-web-next/actions/runs/46858559606/job/143382673695
export const V12_EFFECTIVE_AT = new Date("2026-12-02T10:21:42Z");

export const JOIN_ATTEMPT_RETENTION_MONTHS = 13;

export function joinAttemptPruneCutoff(now: Date, effectiveAt: Date | undefined): Date {
  const legacyCutoff = new Date(now.getTime() - JOIN_ATTEMPT_RETENTION_DAYS * 86_400_000);
  return v12PruneCutoff(now, legacyCutoff, JOIN_ATTEMPT_RETENTION_MONTHS, effectiveAt);
}

export function subtractUtcMonths(now: Date, months: number): Date {
  const result = new Date(now);
  result.setUTCMonth(result.getUTCMonth() - months + 1, 0);
  result.setUTCDate(Math.min(now.getUTCDate(), result.getUTCDate()));
  return result;
}

export const GAME_REVIEW_RETENTION_MONTHS = 36;
export const ACCOUNT_GAME_RETENTION_MONTHS = 12;

export function v12PruneCutoff(
  now: Date,
  oldCutoff: Date,
  months: number,
  effectiveAt: Date | undefined,
): Date {
  if (effectiveAt === undefined) return oldCutoff;

  // Subtract UTC calendar months. Clamp to the last day of the target month
  // when it is shorter. Day 0 of the following month gives that last day.
  const newCutoff = subtractUtcMonths(now, months);

  // Both branches delete rows strictly before their cutoff. Their union is
  // one cutoff, so the existing batched SQL can enforce the whole rule.
  // Keep the old-period branch until V12_EFFECTIVE_AT + 90 days.
  return new Date(
    Math.max(Math.min(oldCutoff.getTime(), effectiveAt.getTime()), newCutoff.getTime()),
  );
}
