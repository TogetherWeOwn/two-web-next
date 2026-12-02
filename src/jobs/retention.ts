// Set to the verified UTC time Privacy Policy v12 went live on /privacy.
// Leave unset until then so every prune job uses its existing retention period.
export const V12_EFFECTIVE_AT: Date | undefined = undefined;

export function v12PruneCutoff(
  now: Date,
  oldCutoff: Date,
  months: number,
  effectiveAt: Date | undefined,
): Date {
  if (effectiveAt === undefined) return oldCutoff;

  // Subtract UTC calendar months. Clamp to the last day of the target month
  // when it is shorter. Day 0 of the following month gives that last day.
  const newCutoff = new Date(now);
  newCutoff.setUTCMonth(newCutoff.getUTCMonth() - months + 1, 0);
  newCutoff.setUTCDate(Math.min(now.getUTCDate(), newCutoff.getUTCDate()));

  // Both branches delete rows strictly before their cutoff. Their union is
  // one cutoff, so the existing batched SQL can enforce the whole rule.
  // Keep the old-period branch until V12_EFFECTIVE_AT + 90 days.
  return new Date(
    Math.max(Math.min(oldCutoff.getTime(), effectiveAt.getTime()), newCutoff.getTime()),
  );
}
