export const CONTENT_EDGE_PATHS = ["/faq", "/rules"] as const;
export const CONTENT_EDGE_STATUS = "x-two-content-cache";
export const CONTENT_CACHE_CONTROL = "public, max-age=3600";
// Edge copies expire after 60 seconds whatever the browser policy allows.
export const CONTENT_STORE_CONTROL = "public, max-age=60, must-revalidate";
const bypassHeader =
  /^(?:authorization|cache-control|cloudflare-workers-version-overrides|cookie|origin|pragma|proxy-authorization|purpose|range|sec-gpc|sec-purpose|upgrade|x-moz|x-two-island|if-.*|x-sveltekit-.*|cf-access-.*)$/;

// Exact anonymous HTML navigations only; every other request keeps the apex path.
export function isCleanContentDocument(request: Request, appUrl: string): boolean {
  if (
    request.method !== "GET" ||
    !appUrl.startsWith("https://") ||
    !CONTENT_EDGE_PATHS.some((path) => request.url === appUrl + path)
  )
    return false;
  const { headers } = request;
  // The exact URL match above is the host check; this only refuses a conflicting Host.
  const host = headers.get("host");
  if (host !== null && host.toLowerCase() !== new URL(appUrl).host) return false;
  const destination = headers.get("sec-fetch-dest");
  const mode = headers.get("sec-fetch-mode");
  if (destination !== null && destination !== "document") return false;
  if (mode !== null && mode !== "navigate") return false;
  const accept = headers
    .get("accept")
    ?.toLowerCase()
    .split(",")
    .map((part) => part.trim());
  if (accept && !accept.includes("text/html") && accept.join() !== "*/*") return false;
  return ![...headers.keys()].some((name) => bypassHeader.test(name));
}

const forbiddenHeaders = [
  "cdn-cache-control",
  "clear-site-data",
  "cloudflare-cdn-cache-control",
  "content-encoding",
  "content-range",
  "location",
  "set-cookie",
];
const sharedVary = new Set(["accept-encoding", "cookie"]);

// Hono and Kit both send this public policy for the session-free pages. A
// rollout render with private policy or viewer-specific Vary never qualifies.
export function isContentDocument(response: Response, policy = CONTENT_CACHE_CONTROL): boolean {
  const { headers } = response;
  const csp = headers.get("content-security-policy");
  const vary = headers.get("vary");
  return (
    response.status === 200 &&
    response.body !== null &&
    headers.get("cache-control") === policy &&
    /^text\/html(?:;|$)/i.test(headers.get("content-type") ?? "") &&
    Boolean(csp?.includes("script-src 'self'") && !csp.includes("'nonce-")) &&
    !forbiddenHeaders.some((name) => headers.has(name)) &&
    (vary === null || vary.split(",").every((name) => sharedVary.has(name.trim().toLowerCase())))
  );
}
