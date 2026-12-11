import type { Context } from "hono";
import { deleteCookie, getSignedCookie } from "hono/cookie";
import { exceptionClass } from "../alerts";
import { AUTH_STATUS_COOKIE, clearAuthStatus } from "../auth-status";
import type { Env } from "../env";
import {
  databaseUnavailable,
  outageRepresentation,
  prefersHtmlError,
  varyAccept,
} from "../error-responses";
import { safeRequestId } from "../http/request-log";
import { SESSION_COOKIE } from "../session-cookie";
import { hashToken, isValidSessionToken, REVOKE_ALL_EXCEPT, type SessionStore } from "../sessions";
import { consumeExpiredWrite } from "../write-recovery";

type SignOutContext = Context<{ Bindings: Env }>;

async function clearCookiesAndRedirect(c: SignOutContext): Promise<Response> {
  deleteCookie(c, SESSION_COOKIE, { path: "/", secure: true, httpOnly: true, sameSite: "Lax" });
  clearAuthStatus(c);
  await consumeExpiredWrite(c);
  return c.redirect("/", 303);
}

function revocationFailureFields(c: SignOutContext, err: unknown) {
  return {
    exception: exceptionClass(err),
    request_id: safeRequestId(c.get("requestId")),
  };
}

function revocationUnavailable(c: SignOutContext) {
  c.header("cache-control", "no-store, private");
  varyAccept(c);
  if (prefersHtmlError(c)) return databaseUnavailable(c);
  if (outageRepresentation(c) === "application/json") return databaseUnavailable(c, true);
  return c.text("Sign-out temporarily unavailable", 503);
}

export async function signOut(
  c: SignOutContext,
  storeFor: () => Promise<SessionStore>,
): Promise<Response> {
  const token = await getSignedCookie(c, c.env.SESSION_SECRET, SESSION_COOKIE);
  if (isValidSessionToken(token)) {
    try {
      const store = await storeFor();
      await store.revoke(await hashToken(token));
      const statusHash = await getSignedCookie(c, c.env.SESSION_SECRET, AUTH_STATUS_COOKIE);
      if (typeof statusHash === "string" && /^[a-f0-9]{64}$/.test(statusHash)) {
        await store.revokeLineage(statusHash);
      }
    } catch (err) {
      console.error("logout revocation failed", revocationFailureFields(c, err));
      return revocationUnavailable(c);
    }
  }
  return clearCookiesAndRedirect(c);
}

export async function signOutEverywhere(
  c: SignOutContext,
  storeFor: () => Promise<SessionStore>,
): Promise<Response> {
  c.header("cache-control", "no-store, private");
  const token = await getSignedCookie(c, c.env.SESSION_SECRET, SESSION_COOKIE);
  if (isValidSessionToken(token)) {
    try {
      const store = await storeFor();
      const session = await store.get(await hashToken(token));
      // Only a live bearer resolves the acting member. A dead bearer
      // revokes nothing, even when its status cookie names a live lineage.
      if (session) {
        await store.revokeUserSessions(session.userId, REVOKE_ALL_EXCEPT);
      }
    } catch (err) {
      console.error("logout everywhere revocation failed", revocationFailureFields(c, err));
      return revocationUnavailable(c);
    }
  }
  return clearCookiesAndRedirect(c);
}
