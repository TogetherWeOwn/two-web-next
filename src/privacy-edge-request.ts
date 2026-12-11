export const PRIVACY_DOCUMENT = "/privacy";

const BYPASS_HEADERS = new Set(
  "authorization cache-control cookie origin pragma proxy-authorization purpose range sec-gpc sec-purpose x-moz x-two-island".split(
    " ",
  ),
);

// Match the original URL to reject even an empty query or an encoded alias.
export function isCleanPrivacyDocument(request: Request, appUrl: string): boolean {
  if (
    request.method !== "GET" ||
    !appUrl.startsWith("https://") ||
    request.url !== `${appUrl}${PRIVACY_DOCUMENT}`
  ) {
    return false;
  }
  const { headers } = request;
  const host = headers.get("host");
  if (host !== null && host.toLowerCase() !== new URL(appUrl).host) return false;
  const mode = headers.get("sec-fetch-mode");
  const destination = headers.get("sec-fetch-dest");
  if (mode !== null && mode !== "navigate") return false;
  if (destination !== null && destination !== "document") return false;
  const accept = headers
    .get("accept")
    ?.toLowerCase()
    .split(",")
    .map((part) => part.trim());
  if (accept && !accept.includes("text/html") && !(accept.length === 1 && accept[0] === "*/*")) {
    return false;
  }
  for (const [name] of headers) {
    if (BYPASS_HEADERS.has(name) || /^(if-|x-sveltekit-|cf-access-)/.test(name)) return false;
  }
  return true;
}
