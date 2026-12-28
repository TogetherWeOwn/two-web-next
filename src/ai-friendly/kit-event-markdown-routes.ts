import { decodeRouteParameter, decodeRoutePath } from "../http/path";

export const EVENTS_MARKDOWN_PATH = "/events.md";
export const EVENT_MARKDOWN_PATH = "/e/:file{.+\\.md}";
export const EVENT_MARKDOWN_ENDPOINT_ID = "/e/[key].md";

const singleMarkdownPath = /^\/e\/([^/\r\n\u2028\u2029]+)\.md$/;
const legacyMarkdownPath = /^\/e\/(.+)\.md$/;

function matchesSingleMarkdown(raw: string, decoded: string): boolean {
  return singleMarkdownPath.test(raw) && singleMarkdownPath.test(decoded);
}

export const KIT_EVENT_MARKDOWN_ROUTES = [
  { method: "GET", path: EVENTS_MARKDOWN_PATH, enabled: true, reads: "public" },
  {
    method: "GET",
    path: EVENT_MARKDOWN_PATH,
    enabled: true,
    reads: "public",
    dynamic: {
      id: EVENT_MARKDOWN_ENDPOINT_ID,
      encoding: "literal",
      literalReason: "Encoded and multi-segment Markdown reads dispatch through legacySuffix.",
      matches: matchesSingleMarkdown,
    },
  },
] as const;

export function kitEventMarkdownKey(request: Request): string | undefined {
  // Apply the same two decode steps as Hono's route match and req.param().
  const key = singleMarkdownPath.exec(decodeRoutePath(new URL(request.url).pathname))?.[1];
  return key === undefined ? undefined : decodeRouteParameter(key);
}

export function legacyEventMarkdownKey(
  request: Request,
  raw: string,
  decoded: string | null,
): string | undefined {
  if (decoded !== null && matchesSingleMarkdown(raw, decoded)) return undefined;
  // Match the legacy constraint after Hono's tolerant path decode. Decode
  // the capture only after matching, as Hono does for req.param("file").
  const key = legacyMarkdownPath.exec(decodeRoutePath(new URL(request.url).pathname))?.[1];
  return key === undefined ? undefined : decodeRouteParameter(key);
}
