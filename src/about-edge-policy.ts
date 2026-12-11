export const ABOUT_EDGE_FILL = "x-two-about-edge-fill";
export const ABOUT_EDGE_DOCUMENT = "x-two-about-edge-document";

const bypassHeaders = (
  "authorization proxy-authorization cookie sec-gpc range upgrade cache-control pragma " +
  "if-match if-modified-since if-none-match if-range if-unmodified-since " +
  "x-two-island x-sveltekit-invalidated x-sveltekit-trailing-slash x-sveltekit-action " +
  "purpose sec-purpose x-moz origin cloudflare-workers-version-overrides"
).split(" ");

/** Shared viewer gate: an anonymous, plain document navigation on an https URL. */
export function isEdgeDocumentViewer(request: Request, url: URL): boolean {
  const { headers } = request;
  const host = headers.get("host");
  const dest = headers.get("sec-fetch-dest");
  const mode = headers.get("sec-fetch-mode");
  const accept = headers.get("accept");
  return (
    url.protocol === "https:" &&
    (host === null || host === url.host) &&
    (dest === null || dest === "document") &&
    (mode === null || mode === "navigate") &&
    (accept === null || /^(?:\*\/\*|text\/html(?:\s*,.*)?)$/i.test(accept)) &&
    !bypassHeaders.some((name) => headers.has(name))
  );
}

export function isAboutEdgeRequest(request: Request, appUrl: string): boolean {
  if (request.method !== "GET" || request.url !== `${appUrl}/about`) return false;
  return isEdgeDocumentViewer(request, new URL(request.url));
}
