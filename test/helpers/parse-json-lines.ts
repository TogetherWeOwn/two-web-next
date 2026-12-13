export type ParsedJsonLine = {
  raw: string;
  value: unknown;
};

export type SkippedJsonLine = {
  raw: string;
  reason: string;
};

export function parseJsonLines(calls: unknown[][]): {
  parsed: ParsedJsonLine[];
  skipped: SkippedJsonLine[];
} {
  const parsed: ParsedJsonLine[] = [];
  const skipped: SkippedJsonLine[] = [];
  for (const args of calls) {
    if (args.length !== 1) continue;
    if (typeof args[0] !== "string") {
      skipped.push({ raw: String(args[0]), reason: "expected a single string log line" });
      continue;
    }
    const raw = args[0] as string;
    try {
      parsed.push({ raw, value: JSON.parse(raw) as unknown });
    } catch (error) {
      skipped.push({
        raw,
        reason: error instanceof Error ? error.message : "unparseable log line",
      });
    }
  }
  return { parsed, skipped };
}
