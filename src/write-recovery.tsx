import { PLANNER_PATH } from "./timezone-planner";
import { type Context, type Next } from "./http/context";
import { firstQueryValue } from "./auth/discord-redirect";
import type { Env } from "./env";
import { publicRateLimitResponse } from "./error-responses";
import { canonicalEventKey, eventKeyAllowed } from "./events/keys";
import { fetchPublicReadGuard } from "./events/routes-shared";
import { exceedsUtf8ByteLimit } from "./http/length-limit";
import { clearedCookieHeader, readSignedCookie, signedCookieHeader } from "./http/signed-cookie";
import { MAX_RETURN_DESTINATION_BYTES, safeNext } from "./join/service";
import { acceptsJson, isJsonMediaType } from "./media-type";
import { refusalBody } from "./json-refusal";
import { AUTH_THROTTLE_PER_MINUTE, checkRequestThrottle } from "./throttle";
import type { RecoveryModel } from "./recovery-outcome";

export const EXPIRED_WRITE_COOKIE = "__Host-two_expired_write";
export const WRITE_RECOVERY_TTL_SECONDS = 600;
type Ctx = Context;

export const recoveryUrl = (next: string) =>
  `/auth/recover?next=${encodeURIComponent(safeNext(next) ?? "/profile")}`;

function writeReturn(request: Request, path: string, appUrl: string): string {
  const key = path.match(/^\/(?:events|e)\/([^/]+)(?:\/|$)/)?.[1];
  const eventReturn =
    key && eventKeyAllowed(key, appUrl) ? `/e/${canonicalEventKey(key) ?? key}` : "/events";
  const fallback =
    adminWriteReturn(path) ?? (path.startsWith("/members/") ? "/profile" : eventReturn);
  try {
    const ref = new URL(request.headers.get("referer") ?? "");
    const originOnly = ref.pathname === "/" && !ref.search;
    if (ref.origin === new URL(appUrl).origin && !originOnly)
      return safeNext(ref.pathname + ref.search) ?? fallback;
  } catch {}
  return fallback;
}

function adminWriteReturn(path: string): string | null {
  if (path !== "/admin" && !path.startsWith("/admin/")) return null;
  const rest = path.slice("/admin".length);
  const candidates: Record<string, string> = {
    "/events": "/admin/events/new",
    "/featured": "/admin/featured/new",
  };
  if (candidates[rest]) return candidates[rest];
  let match = rest.match(/^\/events\/([^/]+)\/(publish|cancel|duplicate|rsvp-pause|rsvp-reopen)$/);
  if (match) return safeNext(`/admin/events/${match[1]}`) ?? "/admin/events";
  match = rest.match(/^\/events\/([^/]+)$/);
  if (match) return safeNext(`/admin/events/${match[1]}`) ?? "/admin/events";
  match = rest.match(/^\/featured\/([^/]+)\/delete$/);
  if (match) return "/admin/featured";
  match = rest.match(/^\/featured\/([^/]+)$/);
  if (match) return safeNext(`/admin/featured/${match[1]}`) ?? "/admin/featured";
  return "/admin";
}

export function expiredWriteBounce(c: Ctx, jsonOnly = false): Promise<Response> {
  return expiredWriteResponse(c.req.raw, c.req.path, c.env, c.get("requestId"), jsonOnly);
}

export async function expiredWriteResponse(
  request: Request,
  path: string,
  env: { APP_URL: string; SESSION_SECRET: string },
  requestId?: string,
  jsonOnly = false,
): Promise<Response> {
  const next = writeReturn(request, path, env.APP_URL);
  const recovery = recoveryUrl(next);
  const headers = { "cache-control": "no-store, private", vary: "Cookie" };
  if (
    jsonOnly ||
    acceptsJson(request.headers.get("accept")) ||
    isJsonMediaType(request.headers.get("content-type"))
  ) {
    return Response.json(
      { ...refusalBody("unauthenticated", requestId), recovery },
      { status: 401, headers },
    );
  }
  return new Response(null, {
    status: 303,
    headers: {
      ...headers,
      location: recovery,
      "set-cookie": await expiredWriteCookie("pending", next, env.SESSION_SECRET),
    },
  });
}

export const RECOVERY_LANDING_HEADERS = { "cache-control": "no-store, private", vary: "Cookie" };

export async function prepareRecoveryLanding(
  request: Request,
  env: Env,
  requestId: string,
): Promise<{ next: string; model: RecoveryModel } | Response> {
  const publicRefusal = await fetchPublicReadGuard(request, env, requestId);
  if (publicRefusal) return publicRefusal;
  const raw = firstQueryValue(new URL(request.url).search, "next");
  const next = safeNext(raw) ?? "/profile";
  const oversized =
    typeof raw === "string" && exceedsUtf8ByteLimit(raw, MAX_RETURN_DESTINATION_BYTES);
  if (!oversized) {
    const verdict = await checkRequestThrottle(
      request,
      env,
      "login-recover",
      AUTH_THROTTLE_PER_MINUTE,
    );
    if (verdict.limited) return publicRateLimitResponse(request, requestId, verdict.retryAfter);
  }
  return {
    next,
    model: {
      title: "Your session expired",
      message:
        "Your earlier changes were not saved. Sign in again, then review and submit them when you are ready.",
      retryUrl: `/auth/discord?next=${encodeURIComponent(next)}`,
      retryLabel: "Log in with Discord",
    },
  };
}

/** Return the pending destination together with its clearing Set-Cookie. */
export async function takeExpiredWrite(request: Request, secret: string) {
  const raw = await readSignedCookie(request, EXPIRED_WRITE_COOKIE, secret);
  const next = raw?.startsWith("pending|") ? safeNext(raw.slice(8)) : null;
  return { next, cookie: clearedCookieHeader(EXPIRED_WRITE_COOKIE) };
}

/**
 * The notice Set-Cookie for a consumed destination. `restored` flashes the
 * resubmit banner after sign-in. `pending` re-arms it after a failed
 * auto-join: the intermediate join_failed page neither renders nor consumes a
 * pending notice, so the retry-to-success callback can still flash it. The
 * input already passed safeNext in takeExpiredWrite, so no hostile
 * destination can be smuggled here.
 */
export function expiredWriteCookie(
  state: "pending" | "restored",
  next: string,
  secret: string,
): Promise<string> {
  return signedCookieHeader(
    EXPIRED_WRITE_COOKIE,
    `${state}|${next}`,
    secret,
    WRITE_RECOVERY_TTL_SECONDS,
  );
}

export async function withExpiredWriteBanner(
  request: Request,
  path: string,
  env: { SESSION_SECRET: string },
  response: Response,
): Promise<Response> {
  if (
    request.method !== "GET" ||
    path.startsWith("/auth/") ||
    path === PLANNER_PATH ||
    response.status !== 200 ||
    !response.headers.get("content-type")?.includes("text/html")
  )
    return response;
  const raw = await readSignedCookie(request, EXPIRED_WRITE_COOKIE, env.SESSION_SECRET);
  const destination = raw?.startsWith("restored|") ? safeNext(raw.slice(9)) : null;
  if (!destination) return response;
  const html = await response.clone().text();
  const { status } = response;
  if (!html.includes("</body>") || !/<main\b[^>]*>/.test(html)) {
    return new Response(html, { status, headers: response.headers });
  }
  const headers = new Headers(response.headers);
  headers.append("set-cookie", clearedCookieHeader(EXPIRED_WRITE_COOKIE));
  headers.set("cache-control", "no-store, private");
  headers.set("vary", "Cookie");
  const banner =
    '<div role="status" tabindex="-1" data-testid="auth-error">You signed in again. Your earlier changes were not saved. Review and submit them again.</div>';
  return new Response(html.replace(/(<main\b[^>]*>)/, `$1${banner}`), { status, headers });
}

export async function expiredWriteBanner(
  c: import("hono").Context<{ Bindings: Env }>,
  next: Next,
): Promise<void> {
  await next();
  const res = await withExpiredWriteBanner(c.req.raw, c.req.path, c.env, c.res);
  if (res === c.res) return;
  c.res = undefined;
  c.res = res;
}
