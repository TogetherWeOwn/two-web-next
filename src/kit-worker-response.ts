// Reusable returned-response protector for the Kit Worker facade.
// Original design and implementation credit: Rick7C2, draft #2092 at
// eb1ba5d47e6d5a35a0a6deb2b7532b4c045865f3 (src/kit-worker-response.ts).
import {
  isKitFallbackDocument,
  robotsTagFor,
  securityHeadersFor,
  withKitFallbackStyleCsp,
} from "./headers";
import { withErrorReference } from "./http/error-reference";
import { PRODUCTION_APEX } from "./http/robots";
import { requestReference, safeRequestId } from "./request-log";

const CLOUDFLARE_BEACON = "https://static.cloudflareinsights.com/beacon.min.js";

export function allowWebAnalytics(response: Response, hostname: string): Response {
  const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (hostname !== PRODUCTION_APEX || mediaType !== "text/html") return response;
  const csp = response.headers.get("content-security-policy");
  if (!csp) return response;

  // Cloudflare injects an integrity-pinned script and may add a version
  // after beacon.min.js/. The collector already matches connect-src 'self'.
  const policy = csp.replace(
    /(^|;\s*)script-src 'self'(?=;|$)/,
    `$& ${CLOUDFLARE_BEACON} ${CLOUDFLARE_BEACON}/`,
  );
  if (policy === csp) return response;
  const output = new Response(response.body, response);
  output.headers.set("content-security-policy", policy);
  return output;
}

// Kit can replace a hook response, or render error.html after the hook throws.
// This boundary runs AFTER adapter.fetch, not inside handle/resolve. Complete
// Hono, Kit and asset envelopes pass through untouched, including their CSP,
// cookies, cache policy and renderer label, except for the apex beacon source
// on HTML and the error reference. It never retries a failed request.
export async function protectKitWorkerResponse(
  request: Request,
  response: Response,
  env: { APP_URL: string; FEATURED_IMAGE_HOSTS?: string },
): Promise<Response> {
  const url = new URL(request.url);
  const security = securityHeadersFor(
    { path: url.pathname, method: request.method, search: url.search },
    env.FEATURED_IMAGE_HOSTS,
  );
  const id = response.status >= 400 ? requestReference(request) : undefined;
  if (security.every(([name]) => response.headers.get(name))) {
    const output = allowWebAnalytics(response, url.hostname);
    return id && output.headers.get("x-request-id") !== id
      ? withErrorReference(request, output, id)
      : output;
  }

  // ASSETS/fetch responses may have immutable headers. Preserve the stream and
  // every non-security header, especially separate Set-Cookie values.
  const headers = new Headers(response.headers);
  for (const [name, value] of security) headers.set(name, value);
  headers.set("cache-control", "private, no-store");
  headers.set("x-two-renderer", "kit");
  headers.set("x-two-origin", "two-web-next");
  headers.set(
    "x-request-id",
    id ?? safeRequestId(response.headers.get("x-request-id")) ?? requestReference(request),
  );
  const contentType = headers.get("content-type") ?? "";
  if (contentType === "text/html" || contentType.toLowerCase() === "text/html; charset=utf-8") {
    headers.set("content-type", "text/html; charset=UTF-8");
  }
  if (contentType.includes("text/html")) {
    const tag = robotsTagFor(env.APP_URL, url.hostname);
    if (tag) headers.set("x-robots-tag", tag);
    if (response.status >= 400 && response.body !== null) {
      // Reuse the existing exact-template style allowlist. Do not inspect JSON,
      // redirects or successful streamed pages. Unreadable errors retain the
      // restrictive CSP, just like the in-hook fallback protection.
      try {
        if (isKitFallbackDocument(await response.clone().text())) {
          headers.set(
            "content-security-policy",
            withKitFallbackStyleCsp(headers.get("content-security-policy")!),
          );
        }
      } catch (error) {
        console.warn("kit edge fallback style probe unreadable; serving without the style hash.", {
          exception: (error as Error)?.constructor?.name ?? "unknown",
        });
      }
    }
  }
  const protectedResponse = allowWebAnalytics(
    new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    }),
    url.hostname,
  );
  return id ? withErrorReference(request, protectedResponse, id) : protectedResponse;
}
