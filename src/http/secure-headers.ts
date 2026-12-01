import { operatorImageHosts } from "../config-warn";
import { gameSlugFromPath } from "../games/routes";
import { LEAF_CRITICAL_CSS_SHA256 } from "../leaf-critical-css";
import { SESSION_COOKIE } from "../session-cookie";
import { STEAM_CALLBACK_PATH } from "../steam/provider";

export const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

// Only the homepage and content leaves inline the critical CSS bundle.
const INLINE_CRITICAL_CSS_PATHS: ReadonlySet<string> = new Set([
  "/",
  "/about",
  "/faq",
  "/rules",
  "/privacy",
]);

export function isInlineCriticalCssPath(path: string): boolean {
  return INLINE_CRITICAL_CSS_PATHS.has(path);
}

// Cloudflare Web Analytics (docs/rum-web-vitals.md): only the vendor beacon
// paths, never the host; it reports to same-origin /cdn-cgi/rum. Signed-in
// requests, private prefixes (decoded, case-folded, slash-collapsed; malformed
// fails closed) and requests referred from a private prefix keep 'self' alone.
const RUM_BEACON = "https://static.cloudflareinsights.com/beacon.min.js";
const RUM_EXCLUDED_PREFIXES =
  "/admin /members /leaderboards/members /profile /auth /privacy /join/callback /join/discord";

function privatePath(raw: string): boolean {
  try {
    const path = decodeURIComponent(raw)
      .replace(/\/{2,}/g, "/")
      .toLowerCase();
    return RUM_EXCLUDED_PREFIXES.split(" ").some((prefix) => path.startsWith(prefix));
  } catch {
    return true;
  }
}

export type RumRequest = { path: string; cookie?: string | null; referer?: string | null };

export function allowsRumBeacon({ path, cookie, referer }: RumRequest): boolean {
  if (cookie?.split(";").some((part) => part.trim().startsWith(`${SESSION_COOKIE}=`))) return false;
  if (referer && (!URL.canParse(referer) || privatePath(new URL(referer).pathname))) return false;
  return !privatePath(path);
}

// Hono's static secureHeaders() policy emits `script-src 'self'` on every
// route; this widens it exactly as securityHeadersFor does for the same request.
export function withRumBeaconScriptSrc(csp: string, request: RumRequest): string {
  if (!allowsRumBeacon(request)) return csp;
  return csp.replace(/script-src 'self'(?=;|$)/, `script-src 'self' ${RUM_BEACON} ${RUM_BEACON}/`);
}

const CSP_REPORT_ENDPOINT = "/csp-reports";
const CSP_REPORT_GROUP = "csp-endpoint";

// Kit mirrors Hono's wire policy here. HSTS stays at the Cloudflare edge.
export function securityHeadersFor(
  request: RumRequest & { method: string },
  featuredImageHosts?: string,
): Array<[string, string]> {
  const framed = request.path === "/join" && ["GET", "HEAD"].includes(request.method);
  const images = operatorImageHosts(featuredImageHosts).map((host) => `https://${host}`);
  if (request.path === "/deals" || gameSlugFromPath(request.path)) {
    images.push("https://images.igdb.com");
  }
  const leafStyle = isInlineCriticalCssPath(request.path)
    ? [`'sha256-${LEAF_CRITICAL_CSS_SHA256}'`]
    : [];
  const csp = [
    ["default-src", "'self'"],
    ["base-uri", "'self'"],
    ["connect-src", "'self'"],
    ["object-src", "'none'"],
    ["img-src", "'self'", ...images],
    ["frame-src", framed ? "https://discord.com/widget" : "'none'"],
    ["style-src", "'self'", ...leafStyle],
    ["script-src", "'self'", ...(allowsRumBeacon(request) ? [RUM_BEACON, `${RUM_BEACON}/`] : [])],
    ["font-src", "'self'"],
    ["frame-ancestors", "'none'"],
    ["form-action", "'self'"],
    ["report-to", CSP_REPORT_GROUP],
  ]
    .map((directive) => directive.join(" "))
    .join("; ");
  return [
    ["Cross-Origin-Embedder-Policy", "credentialless"],
    ["Cross-Origin-Resource-Policy", "same-origin"],
    ["Cross-Origin-Opener-Policy", "same-origin"],
    ["Origin-Agent-Cluster", "?1"],
    [
      "Referrer-Policy",
      request.path === STEAM_CALLBACK_PATH ? "no-referrer" : SECURITY_HEADERS["Referrer-Policy"]!,
    ],
    ["X-Content-Type-Options", SECURITY_HEADERS["X-Content-Type-Options"]!],
    ["X-DNS-Prefetch-Control", "off"],
    ["X-Download-Options", "noopen"],
    ["X-Frame-Options", SECURITY_HEADERS["X-Frame-Options"]!],
    ["X-Permitted-Cross-Domain-Policies", "none"],
    ["X-XSS-Protection", "0"],
    ["Content-Security-Policy", csp],
    ["Permissions-Policy", SECURITY_HEADERS["Permissions-Policy"]!],
    ["Reporting-Endpoints", `${CSP_REPORT_GROUP}="${CSP_REPORT_ENDPOINT}"`],
  ];
}
