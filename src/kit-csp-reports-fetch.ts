import { processCspReport } from "./csp-reports";
import type { Env } from "./env";
import { decodeRoutePath } from "./http/path";

export const KIT_CSP_REPORTS_ROUTE = {
  method: "POST",
  path: "/csp-reports",
  enabled: true,
  allowEncoded: true,
  reads: "public",
} as const;

export function fetchKitCspReports(
  request: Request,
  env: Pick<Env, "CSP_REPORT_SAMPLE_RATE">,
): Promise<Response> | null {
  if (
    request.method !== KIT_CSP_REPORTS_ROUTE.method ||
    decodeRoutePath(new URL(request.url).pathname) !== KIT_CSP_REPORTS_ROUTE.path
  )
    return null;

  return processCspReport(request, env).then(
    () => new Response(null, { status: 204, headers: { "cache-control": "no-store" } }),
  );
}
