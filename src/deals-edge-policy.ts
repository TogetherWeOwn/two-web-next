import { isEdgeDocumentViewer } from "./about-edge-policy";

export const DEALS_EDGE_FILL = "x-two-deals-edge-fill";
/** Set by the origin on an eligible document; the value is its edge TTL in seconds. */
export const DEALS_EDGE_DOCUMENT = "x-two-deals-edge-document";
export const DEALS_EDGE_MAX_TTL_SECONDS = 60;

// Only the bare hub and a single store page are eligible. Every other query
// (out, view, page, price, ...) is a redirect, directory or filtered view.
const eligiblePath = /^(?:\?store=[a-z0-9-]{1,32})?$/;

export function isDealsEdgeRequest(request: Request, appUrl: string): boolean {
  const base = `${appUrl}/deals`;
  if (request.method !== "GET" || !request.url.startsWith(base)) return false;
  if (!eligiblePath.test(request.url.slice(base.length))) return false;
  return isEdgeDocumentViewer(request, new URL(request.url));
}

/**
 * Edge TTL for a rendered document, or 0 when it must not be stored. An offer
 * never stays in the edge past its own valid_until: the TTL shrinks to the
 * soonest expiry less a second for the render-to-store gap, and an already-expired or unparseable offer disables storing.
 */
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

/** The origin side of the fill handshake: the header value to send, or null. */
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
