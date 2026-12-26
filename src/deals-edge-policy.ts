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

/** A date that ends or changes something on /deals, whether or not the page shows it. */
export type Expiring = { validUntil: string; discountUntil?: string };

export function dealsEdgeTtlSeconds(deals: readonly Expiring[], now = Date.now()): number {
  let ttl = DEALS_EDGE_MAX_TTL_SECONDS;
  for (const { validUntil, discountUntil = validUntil } of deals) {
    const until = Math.min(Date.parse(validUntil), Date.parse(discountUntil));
    ttl = Math.min(ttl, Math.floor((until - now) / 1000) - 1);
  }
  return ttl > 0 ? ttl : 0;
}

export function dealsEdgeDocumentTtl(
  request: Request,
  appUrl: string,
  deals: readonly Expiring[],
): string | null {
  if (request.headers.get(DEALS_EDGE_FILL) !== "1" || !isDealsEdgeRequest(request, appUrl)) {
    return null;
  }
  const ttl = dealsEdgeTtlSeconds(deals);
  return ttl > 0 ? String(ttl) : null;
}
