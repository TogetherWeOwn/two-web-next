import { operatorImageHosts } from "../config-warn";
import { gameSlugFromPath } from "../games/routes";
import { LEAF_CRITICAL_CSS_SHA256 } from "../leaf-critical-css";
import { STEAM_CALLBACK_PATH } from "../steam/provider";
import { PRODUCTION_APEX } from "./robots";

export const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

// OAuth and OpenID callbacks and the price alert stop link carry credentials
// in the query. Every response to those paths (any trailing-slash,
// case or percent-encoded variant) or to any URL carrying those parameters or
// a signed Steam notice sends only the origin as Referer: neither onward
// navigation nor the edge Web Analytics beacon may carry the URL
// (docs/rum-web-vitals.md). `strict-origin`, not `no-referrer`: forms on these
// pages still send an exact Origin, which the same-origin POST guards require.
export const CREDENTIAL_URL_PATHS: ReadonlySet<string> = new Set([
  STEAM_CALLBACK_PATH,
  "/auth/discord/callback",
  "/join/callback",
  "/alerts/stop",
]);

// Signed values that ride a URL onto an HTML page (the Steam link notice).
const CREDENTIAL_QUERY_KEYS: ReadonlySet<string> = new Set(["code", "state", "steam_notice"]);

function carriesCredentialUrl(path: string, search: string): boolean {
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    // A malformed escape still gets the raw-path check below.
  }
  for (const candidate of [path, decoded])
    if (CREDENTIAL_URL_PATHS.has(candidate.replace(/\/+$/, "").toLowerCase())) return true;
  const params = new URLSearchParams(search);
  for (const key of params.keys())
    if (CREDENTIAL_QUERY_KEYS.has(key) || key.startsWith("openid.")) return true;
  // A return destination (`/auth/recover?next=/profile?steam_notice=…`) can
  // nest a credential URL one level down.
  const next = params.get("next");
  if (next?.includes("?")) return carriesCredentialUrl("/", next.slice(next.indexOf("?")));
  return false;
}

export function referrerPolicyFor(path: string, search = ""): string {
  // The Steam callback only redirects and has always sent no Referer.
  if (path === STEAM_CALLBACK_PATH) return "no-referrer";
  return carriesCredentialUrl(path, search)
    ? "strict-origin"
    : SECURITY_HEADERS["Referrer-Policy"]!;
}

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

const CSP_REPORT_ENDPOINT = "/csp-reports";
const CSP_REPORT_GROUP = "csp-endpoint";

const CLOUDFLARE_BEACON = "https://static.cloudflareinsights.com/beacon.min.js";

export function scriptSourcesFor(hostname?: string, contentType?: string | null): string[] {
  const mediaType = contentType?.split(";", 1)[0]?.trim().toLowerCase();
  if (hostname === PRODUCTION_APEX && mediaType === "text/html") {
    // The edge injects the integrity-pinned beacon and may version its URL
    // with a suffix after beacon.min.js/. The collector is same-origin.
    return ["'self'", CLOUDFLARE_BEACON, `${CLOUDFLARE_BEACON}/`];
  }
  return ["'self'"];
}

// Kit mirrors Hono's wire policy here. HSTS stays at the Cloudflare edge.
export function securityHeadersFor(
  request: { path: string; method: string; search?: string },
  featuredImageHosts?: string,
  response?: { hostname: string; contentType: string | null },
): Array<[string, string]> {
  const framed = request.path === "/join" && ["GET", "HEAD"].includes(request.method);
  const images = operatorImageHosts(featuredImageHosts).map((host) => `https://${host}`);
  if (["/deals", "/games"].includes(request.path) || gameSlugFromPath(request.path)) {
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
    ["script-src", ...scriptSourcesFor(response?.hostname, response?.contentType)],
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
      request.path === "/deals" ? "no-referrer" : referrerPolicyFor(request.path, request.search),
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
