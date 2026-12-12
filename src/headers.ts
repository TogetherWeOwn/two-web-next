import type { Context, Next } from "hono";
import { KIT_FALLBACK_INLINE_STYLE, KIT_FALLBACK_STYLE_SHA256 } from "./ember-fallback-style";
import type { Env } from "./env";
import { LEAF_CRITICAL_CSS_SHA256 } from "./leaf-critical-css";
import { robotsTagFor } from "./http/robots";
import {
  isInlineCriticalCssPath,
  referrerPolicyFor,
  SECURITY_HEADERS as SECURITY,
} from "./http/secure-headers";

export { KIT_FALLBACK_INLINE_STYLE, KIT_FALLBACK_STYLE_SHA256, robotsTagFor };
export { referrerPolicyFor, SECURITY_HEADERS, securityHeadersFor } from "./http/secure-headers";

export function stagingRobots(c: Context<{ Bindings: Env }>): string | null {
  let serving: string | undefined;
  try {
    serving = new URL(c.req.url).hostname;
  } catch {
    serving = undefined;
  }
  return robotsTagFor(c.env.APP_URL, serving);
}

export async function robotsTag(c: Context<{ Bindings: Env }>, next: Next): Promise<void> {
  await next();
  const contentType = c.res.headers.get("content-type") ?? "";
  if (!contentType.includes("text/html")) return;
  let serving: string | undefined;
  try {
    serving = new URL(c.req.url).hostname;
  } catch {
    serving = undefined;
  }
  const tag = robotsTagFor(c.env.APP_URL, serving);
  if (tag) c.res.headers.set("X-Robots-Tag", tag);
}

export function isContentLeafPath(path: string): boolean {
  return isInlineCriticalCssPath(path) && path !== "/";
}

export function leafInlineStyleCsp(c: Context): void {
  if (!isInlineCriticalCssPath(c.req.path)) return;
  const csp = c.res.headers.get("Content-Security-Policy");
  if (!csp || !csp.includes("style-src 'self'")) return;
  c.res.headers.set(
    "Content-Security-Policy",
    csp.replace("style-src 'self'", `style-src 'self' 'sha256-${LEAF_CRITICAL_CSS_SHA256}'`),
  );
}

export function callbackNoReferrer(c: Context): void {
  const policy = referrerPolicyFor(c.req.path, new URL(c.req.url).search);
  if (policy === SECURITY["Referrer-Policy"]) return;
  try {
    c.res.headers.set("Referrer-Policy", policy);
  } catch {
    c.res = new Response(c.res.body, c.res);
    c.res.headers.set("Referrer-Policy", policy);
  }
}

export function isKitFallbackDocument(body: string): boolean {
  return body.includes(`<style>${KIT_FALLBACK_INLINE_STYLE}</style>`);
}

export function withKitFallbackStyleCsp(csp: string): string {
  if (csp.includes(KIT_FALLBACK_STYLE_SHA256)) return csp;
  return csp.replace("style-src 'self'", `style-src 'self' 'sha256-${KIT_FALLBACK_STYLE_SHA256}'`);
}
