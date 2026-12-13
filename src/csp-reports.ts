import type { Context } from "hono";
import type { Env } from "./env";
import { warnInvalidConfigOnce } from "./config-warn";
import { readCappedBody } from "./csp-report-body";
import { redactCspReportUri } from "./csp-report-uri";
import { createLogBudget } from "./log-budget";

export { MAX_CSP_REPORT_BYTES, readCappedBody } from "./csp-report-body";
export type { CappedBody } from "./csp-report-body";

type CspReportFields = {
  "blocked-uri"?: unknown;
  blockedURL?: unknown;
  "violated-directive"?: unknown;
  effectiveDirective?: unknown;
  "document-uri"?: unknown;
  documentURL?: unknown;
  url?: unknown;
  "source-file"?: unknown;
  sourceFile?: unknown;
  "line-number"?: unknown;
  lineNumber?: unknown;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Pull the violation object out of either report shape.
 * Returns null when the body is not a recognisable report.
 */
export function extractCspReport(raw: string): CspReportFields | null {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return null;
  }
  // Classic `report-uri` shape: {"csp-report": {...}}.
  if (isRecord(decoded) && isRecord(decoded["csp-report"]))
    return decoded["csp-report"] as CspReportFields;
  // Reporting API shape: [{...}, ...] — still handle only the first report.
  if (Array.isArray(decoded) && isRecord(decoded[0])) {
    const first = decoded[0];
    if ("type" in first && (first.type !== "csp-violation" || !isRecord(first.body))) return null;
    if (!isRecord(first.body)) return first as CspReportFields;
    return typeof first.url === "string"
      ? { ...first.body, url: firstString(first.body.url, first.url) }
      : (first.body as CspReportFields);
  }
  return null;
}

const firstString = (...vals: unknown[]): string | null => {
  for (const v of vals) if (typeof v === "string") return v;
  return null;
};

const firstNumber = (...vals: unknown[]): number | null => {
  for (const v of vals) if (typeof v === "number" && Number.isFinite(v)) return v;
  return null;
};

/** Fixed-key log line. URI credentials are removed; non-scalars collapse to null. */
export function cspReportLogFields(report: CspReportFields): {
  blocked_uri: string | null;
  violated_directive: string | null;
  document_uri: string | null;
  source_file: string | null;
  line_number: number | null;
} {
  return {
    blocked_uri: redactCspReportUri(firstString(report["blocked-uri"], report.blockedURL)),
    violated_directive: firstString(report["violated-directive"], report.effectiveDirective),
    document_uri: redactCspReportUri(
      firstString(report["document-uri"], report.documentURL, report.url),
    ),
    source_file: redactCspReportUri(firstString(report["source-file"], report.sourceFile)),
    line_number: firstNumber(report["line-number"], report.lineNumber),
  };
}

export function parseCspSampleRate(raw: string | undefined): number {
  if (raw === undefined) return 1.0;
  let rate: number;
  try {
    rate = Number.parseFloat(raw);
  } catch {
    rate = Number.NaN;
  }
  if (!Number.isFinite(rate)) {
    if (typeof raw !== "string" || raw.trim() !== "")
      warnInvalidConfigOnce("CSP_REPORT_SAMPLE_RATE");
    return 1.0;
  }
  return Math.min(1, Math.max(0, rate));
}

export function shouldSampleReport(rate: number, random: () => number = Math.random): boolean {
  if (rate >= 1.0) return true;
  if (rate <= 0.0) return false;
  return random() <= rate;
}

const takeCspLogToken = createLogBudget("csp.report.shed");

export async function processCspReport(
  request: Request,
  env: Pick<Env, "CSP_REPORT_SAMPLE_RATE">,
): Promise<void> {
  try {
    const body = await readCappedBody(request);
    if (body.truncated) {
      if (takeCspLogToken()) console.warn("csp.report.dropped_oversize", { bytes: body.bytes });
      return;
    }
    const report = extractCspReport(body.text);
    if (report === null) {
      if (body.text !== "") {
        if (shouldSampleReport(parseCspSampleRate(env.CSP_REPORT_SAMPLE_RATE))) {
          if (takeCspLogToken()) console.warn("csp.report.malformed", { bytes: body.bytes });
        }
      }
      return;
    }
    if (shouldSampleReport(parseCspSampleRate(env.CSP_REPORT_SAMPLE_RATE))) {
      if (takeCspLogToken()) console.warn("csp.report.violation", cspReportLogFields(report));
    }
  } catch (err) {
    try {
      if (takeCspLogToken())
        console.warn("csp.report.sink_failed", {
          exception: err instanceof Error ? err.name : typeof err,
        });
    } catch {}
  }
}

export async function cspReportsRoute(c: Context<{ Bindings: Env }>): Promise<Response> {
  c.header("cache-control", "no-store");
  await processCspReport(c.req.raw, c.env);
  return c.body(null, 204);
}
