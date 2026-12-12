import { isEdgeDocumentViewer } from "./about-edge-policy";

export const DEALS_EDGE_FILL = "x-two-deals-edge-fill";
export const DEALS_EDGE_DOCUMENT = "x-two-deals-edge-document";
export const DEALS_EDGE_MAX_TTL_SECONDS = 60;

const eligiblePath = /^(?:\?store=[a-z0-9-]{1,32})?$/;

export function isDealsEdgeRequest(request: Request, appUrl: string): boolean {
  const base = `${appUrl}/deals`;
  if (request.method !== "GET" || !request.url.startsWith(base)) return false;
  if (!eligiblePath.test(request.url.slice(base.length))) return false;
  return isEdgeDocumentViewer(request, new URL(request.url));
}

export function dealsEdgeTtlSeconds(
  deals: readonly { validUntil: string }[],
  now = Date.now(),
): number {
  let ttl = DEALS_EDGE_MAX_TTL_SECONDS;
  for (const { validUntil } of deals) {
    ttl = Math.min(ttl, Math.floor((Date.parse(validUntil) - now) / 1000) - 1);
  }
  return ttl > 0 ? ttl : 0;
}

export function dealsEdgeDocumentTtl(
  request: Request,
  appUrl: string,
  deals: readonly { validUntil: string }[],
): string | null {
  if (request.headers.get(DEALS_EDGE_FILL) !== "1" || !isDealsEdgeRequest(request, appUrl)) {
    return null;
  }
  const ttl = dealsEdgeTtlSeconds(deals);
  return ttl > 0 ? String(ttl) : null;
}
