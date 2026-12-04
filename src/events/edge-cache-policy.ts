import { isKitNoticeDocument } from "../kit-restored-write";

export const EVENTS_EDGE_EXPIRY = "x-two-events-cache-until";
export const EVENTS_EDGE_FILL = "x-two-events-cache-fill";

const BYPASS_HEADERS = (
  "authorization cache-control cloudflare-workers-version-overrides cookie pragma range upgrade x-moz " +
  "if-match if-modified-since if-none-match if-range if-unmodified-since"
).split(" ");

export function isEventsEdgeRequest(request: Request, appUrl: string): boolean {
  return (
    request.url === `${appUrl}/events` &&
    isKitNoticeDocument(request) &&
    !BYPASS_HEADERS.some((header) => request.headers.has(header))
  );
}
