// Journey return state (TOG-10356). Ports the legacy session keys from
// tests/Feature/Auth/ReturnToPageTest.php and AlreadyMemberReinviteTest.php
// onto signed cookies — the only session this worker has is the one being
// minted, so the Laravel `login_next` / `url.intended` / `join_result` keys
// travel as short-lived, signed, HttpOnly cookies instead.
//
// Contract (ReturnToPageTest):
// - A safe `?next=` on the sign-in link rides the OAuth round trip; a hostile
//   value (absolute, protocol-relative, backslash, scheme, whitespace) leaves
//   no trace.
// - A gate that bounces a guest records where they were headed; the callback
//   returns them there when no explicit next exists (login_next > url.intended
//   > default landing).
// - Every terminal path — success, denial, failure — clears both cookies, so
//   a stale value can never surprise a later sign-in.
// - Both values pass safeNext again at consume time: a forged cookie never
//   verifies, and even a signed-but-hostile value cannot redirect off-app.
//
// join_result is the one-shot confirmation flash: set when the join callback
// signs the member in, consumed (deleted) on the first of /, /join, /profile
// that renders it — like the legacy session flash.
import type { Context } from "hono";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import type { Env } from "./env";
import { clearedCookieHeader, readSignedCookie, signedCookieHeader } from "./http/signed-cookie";
import { safeNext } from "./join/service";
import { expiredWriteBounce } from "./write-recovery";

export const LOGIN_NEXT_COOKIE = "__Host-two_login_next";
export const LOGIN_INTENDED_COOKIE = "__Host-two_login_intended";
export const JOIN_RESULT_COOKIE = "__Host-two_join_result";
// Same ten-minute window as the OAuth state cookie it accompanies.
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

/** The one Set-Cookie line for a new login's explicit destination. */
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
export async function bounceToLogin(c: Ctx): Promise<Response> {
  // A bounced write goes back to the page, never into a re-submit — admin
  // writes included (writeReturn maps them onto their GET form page).
  if (!["GET", "HEAD"].includes(c.req.method)) return expiredWriteBounce(c);
  if (c.req.method === "GET" || c.req.method === "HEAD") {
    const url = new URL(c.req.url);
    const dest = url.pathname + url.search;
    // Length-bound at write time (safeNext parity): an oversized page
    // records no live cookie — the bounce itself still enters OAuth. A
    // rejected value also clears a stale intended cookie so the callback
    // cannot honor another journey's return.
    if (safeNext(dest)) {
      await setSignedCookie(c, LOGIN_INTENDED_COOKIE, dest, c.env.SESSION_SECRET, {
        ...cookieOpts,
        maxAge: JOURNEY_TTL_SECONDS,
      });
    } else {
      deleteCookie(c, LOGIN_INTENDED_COOKIE, deleteOpts);
    }
  }
  c.header("cache-control", "no-store, private");
  c.header("vary", "Cookie");
  return c.redirect("/auth/discord", 302);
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

/** Re-record the intended destination for a retry after a failed auto-join. */
export const loginIntendedCookie = (returnTo: string, secret: string) =>
  signedCookieHeader(LOGIN_INTENDED_COOKIE, returnTo, secret, JOURNEY_TTL_SECONDS);

/** The join outcomes that carry a confirmation banner (legacy join_result). */
export type JoinResult = "added" | "already_member";

/** Flash the one-shot join confirmation onto the callback's redirect response. */
export async function recordJoinResult(c: Ctx, result: JoinResult): Promise<void> {
  await setSignedCookie(c, JOIN_RESULT_COOKIE, result, c.env.SESSION_SECRET, {
    ...cookieOpts,
    maxAge: JOURNEY_TTL_SECONDS,
  });
}

/** Read without consuming: HEAD has no visible body, so leaves the flash pending. */
export async function readJoinResult(c: Ctx): Promise<JoinResult | null> {
  if (c.req.method !== "GET") return null;
  const value = await getSignedCookie(c, c.env.SESSION_SECRET, JOIN_RESULT_COOKIE);
  return value === "added" || value === "already_member" ? value : null;
}

/** Read-and-delete for a visible landing; audited reads defer this until allowed. */
export async function takeJoinResult(c: Ctx): Promise<JoinResult | null> {
  const value = await readJoinResult(c);
  if (value) deleteCookie(c, JOIN_RESULT_COOKIE, deleteOpts);
  return value;
}
