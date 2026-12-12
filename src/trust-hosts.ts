import type { Context, Next } from "hono";
import type { Env } from "./env";
import { notFoundResponse } from "./errors";
import { isTrustedHost } from "./http/trust-hosts";
import { safeRequestId } from "./request-log";

export { isTrustedHost, normalizeHost, trustedHost } from "./http/trust-hosts";

// X-Forwarded-Host is deliberately ignored: it is
// client-controlled, and absolute URLs always come from APP_URL.
export function trustHosts() {
  return async (c: Context<{ Bindings: Env }>, next: Next) => {
    let urlHost: string | null = null;
    try {
      urlHost = new URL(c.req.url).host;
    } catch {}
    if (urlHost === null || !isTrustedHost(c.env.APP_URL, [c.req.header("host"), urlHost])) {
      const requestId = safeRequestId(c.get("requestId"));
      console.warn(
        JSON.stringify({
          event: "http.untrusted_host",
          ...(requestId ? { request_id: requestId } : {}),
          next_action: "check_app_url_and_proxy_host",
        }),
      );
      return notFoundResponse(c);
    }
    await next();
  };
}
