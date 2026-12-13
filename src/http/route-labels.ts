export function selectRouteLabel(patterns: readonly string[], respondingIndex: number): string {
  const responded = patterns[respondingIndex];
  if (responded && !responded.endsWith("*")) return responded;
  return patterns.find((pattern) => !pattern.endsWith("*")) ?? "unmatched";
}
