import type { Context } from "hono";
import { deleteCookie, getSignedCookie } from "hono/cookie";
import type { Env } from "./env";
import { clearedCookieHeader, readSignedCookie, signedCookieHeader } from "./http/signed-cookie";
import { safeNext } from "./join/service";
import { expiredWriteResponse } from "./write-recovery";

export const LOGIN_NEXT_COOKIE = "__Host-two_login_next";
export const LOGIN_INTENDED_COOKIE = "__Host-two_login_intended";
export const JOIN_RESULT_COOKIE = "__Host-two_join_result";
export const JOURNEY_TTL_SECONDS = 600;

// `any` env so callers carrying middleware Variables (profiles' viewer, the
// admin guard's actor/access) can pass their Context unchanged; hono's own
// cookie helpers take the untyped Context too.
type Ctx = Context<any>;

const cookieOpts = { path: "/", secure: true, httpOnly: true, sameSite: "Lax" as const };
// Deletion repeats the set attributes (minus maxAge): a clearing Set-Cookie
// without HttpOnly/SameSite is flagged by scanners and risks the browser
// keeping a differently-scoped twin. Shared with the Kit profile hook core
// so both deletions carry identical attributes.
export const deleteOpts = { ...cookieOpts };

/**
 * Explicit `?next=` on the sign-in link. A safe value rides OAuth; anything
 * else leaves no trace (legacy: hostile writes never reach login_next).
 *
 * Every new login replaces the explicit destination: a missing or hostile
 * value deletes a stale explicit cookie from an abandoned earlier login, so
 * the callback cannot honor another journey's return. The gate-recorded
 * intended cookie is untouched — the callback falls back to it.
 */
export async function rememberLoginNext(c: Ctx, raw: string | undefined): Promise<void> {
  c.header("set-cookie", await loginNextCookie(raw, c.env.SESSION_SECRET), { append: true });
}

export async function loginNextCookie(raw: string | undefined, secret: string): Promise<string> {
  const next = safeNext(raw);
  return next
    ? signedCookieHeader(LOGIN_NEXT_COOKIE, next, secret, JOURNEY_TTL_SECONDS)
    : clearedCookieHeader(LOGIN_NEXT_COOKIE);
}

/**
 * Auth-gate bounce for a guest: record the page they asked for, then send
 * them into the ordinary Discord OAuth flow (legacy url.intended). GET/HEAD
 * only — a bounced write goes back to the page, never into a re-submit.
 */
export function bounceToLogin(c: Ctx): Promise<Response> {
  return loginBounceResponse(c.req.raw, c.req.path, c.env, c.get("requestId"));
}

export async function loginBounceResponse(
  request: Request,
  path: string,
  env: Pick<Env, "APP_URL" | "SESSION_SECRET">,
  requestId?: string,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD")
    return expiredWriteResponse(request, path, env, requestId);
  const url = new URL(request.url);
  const next = safeNext(url.pathname + url.search);
  return new Response(null, {
    status: 302,
    headers: {
      location: "/auth/discord",
      "cache-control": "no-store, private",
      vary: "Cookie",
      "set-cookie": next
        ? await loginIntendedCookie(next, env.SESSION_SECRET)
        : clearedCookieHeader(LOGIN_INTENDED_COOKIE),
    },
  });
}

/**
 * Consume the return journey on the OAuth callback. Always deletes both
 * cookies — success, denial and failure paths all clear the state — and
 * answers the resolved destination: explicit next, then the recorded
 * intended page, else null for the caller's default landing.
 */
export async function consumeLoginReturn(c: Ctx): Promise<string | null> {
  const { returnTo, cookies } = await takeLoginReturn(c.req.raw, c.env.SESSION_SECRET);
  for (const line of cookies) c.header("set-cookie", line, { append: true });
  return returnTo;
}

/** Fetch form of consumeLoginReturn: the destination plus both clearing Set-Cookie lines. */
export async function takeLoginReturn(request: Request, secret: string) {
  const [rawNext, rawIntended] = await Promise.all([
    readSignedCookie(request, LOGIN_NEXT_COOKIE, secret),
    readSignedCookie(request, LOGIN_INTENDED_COOKIE, secret),
  ]);
  return {
    returnTo: safeNext(rawNext) ?? safeNext(rawIntended),
    cookies: [clearedCookieHeader(LOGIN_NEXT_COOKIE), clearedCookieHeader(LOGIN_INTENDED_COOKIE)],
  };
}

export const loginIntendedCookie = (returnTo: string, secret: string) =>
  signedCookieHeader(LOGIN_INTENDED_COOKIE, returnTo, secret, JOURNEY_TTL_SECONDS);

export type JoinResult = "added" | "already_member";

export const joinResultCookie = (result: JoinResult, secret: string) =>
  signedCookieHeader(JOIN_RESULT_COOKIE, result, secret, JOURNEY_TTL_SECONDS);

export async function readJoinResult(c: Ctx): Promise<JoinResult | null> {
  if (c.req.method !== "GET") return null;
  const value = await getSignedCookie(c, c.env.SESSION_SECRET, JOIN_RESULT_COOKIE);
  return value === "added" || value === "already_member" ? value : null;
}

export async function takeJoinResult(c: Ctx): Promise<JoinResult | null> {
  const value = await readJoinResult(c);
  if (value) deleteCookie(c, JOIN_RESULT_COOKIE, deleteOpts);
  return value;
}
