import { processCspReport } from "./csp-reports";
import type { Env } from "./env";

export const KIT_CSP_REPORTS_ROUTE = {
  method: "POST",
  path: "/csp-reports",
  enabled: true,
  reads: "public",
} as const;

// The dispatcher owns ingress and global response headers.
export function fetchKitCspReports(
  request: Request,
  env: Pick<Env, "CSP_REPORT_SAMPLE_RATE">,
): Promise<Response> | null {
  if (
    request.method !== KIT_CSP_REPORTS_ROUTE.method ||
    new URL(request.url).pathname !== KIT_CSP_REPORTS_ROUTE.path
  )
    return null;

  // Reuse the bounded reader, sampling and isolate log budget with Hono.
  return processCspReport(request, env).then(
    () => new Response(null, { status: 204, headers: { "cache-control": "no-store" } }),
  );
}
