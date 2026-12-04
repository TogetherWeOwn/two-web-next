import { isKitNoticeDocument } from "../http/kit-notice-document";

export const EVENTS_EDGE_EXPIRY = "x-two-events-cache-until";
export const EVENTS_EDGE_TTL_MS = 60_000;

const BYPASS_HEADERS = [
  "authorization",
  "cache-control",
  "cookie",
  "if-match",
  "if-modified-since",
  "if-none-match",
  "if-range",
  "if-unmodified-since",
  "pragma",
  "range",
  "upgrade",
  "x-moz",
];

export function isEventsEdgeRequest(request: Request, appUrl: string): boolean {
  return (
    request.url === `${appUrl}/events` &&
    isKitNoticeDocument(request) &&
    !BYPASS_HEADERS.some((header) => request.headers.has(header))
  );
}

export function isEventsHtml(response: Response): boolean {
  return (
    response.status === 200 &&
    response.body !== null &&
    !response.headers.has("set-cookie") &&
    /^text\/html(?:;|$)/i.test(response.headers.get("content-type") ?? "")
  );
}
