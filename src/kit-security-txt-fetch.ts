import type { Env } from "./env";
import { decodeRoutePath } from "./http/path";
import { KIT_SECURITY_TXT_ROUTE } from "./kit-security-txt-route";
import { buildSecurityTxt } from "./security-txt";

export function fetchKitSecurityTxt(request: Request, env: Pick<Env, "APP_URL">): Response | null {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  if (decodeRoutePath(new URL(request.url).pathname) !== KIT_SECURITY_TXT_ROUTE.path) return null;

  return new Response(request.method === "HEAD" ? null : buildSecurityTxt(env.APP_URL), {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "public, max-age=3600",
    },
  });
}
