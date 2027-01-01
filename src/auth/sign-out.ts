import { exceptionClass } from "../alerts";
import type { Env } from "../env";
import { endpointFailure } from "../error-responses";
import { negotiateErrorAccept } from "../http/accepts";
import { AUTH_STATUS_COOKIE } from "../http/auth-status";
import { safeRequestId } from "../http/request-log";
import { clearedCookieHeader, readSignedCookie } from "../http/signed-cookie";
import { SESSION_COOKIE } from "../session-cookie";
import { hashToken, isValidSessionToken, REVOKE_ALL_EXCEPT, type SessionStore } from "../sessions";
import { EXPIRED_WRITE_COOKIE } from "../write-recovery";

export type SignOutPath = "/logout" | "/logout/everywhere";

function revocationUnavailable(request: Request, requestId?: string) {
  const accept = negotiateErrorAccept(request.headers.get("Accept"));
  if (accept.prefersHtml || accept.type === "application/json")
    return endpointFailure(request, requestId, new Headers(), true);
  return new Response("Sign-out temporarily unavailable", {
    status: 503,
    headers: {
      "cache-control": "no-store, private",
      "content-type": "text/plain; charset=UTF-8",
      vary: "Accept",
    },
  });
}

export async function signOut(
  request: Request,
  env: Env,
  storeFor: () => Promise<SessionStore>,
  path: SignOutPath,
  requestId?: string,
): Promise<Response> {
  const everywhere = path === "/logout/everywhere";
  const token = await readSignedCookie(request, SESSION_COOKIE, env.SESSION_SECRET);
  let location = everywhere ? "/?n=signout_incomplete" : "/";
  if (isValidSessionToken(token)) {
    try {
      const store = await storeFor();
      const hash = await hashToken(token);
      if (everywhere) {
        const session = await store.get(hash);
        if (session) {
          await store.revokeUserSessions(session.userId, REVOKE_ALL_EXCEPT);
          location = "/";
        }
      } else {
        await store.revoke(hash);
        const statusHash = await readSignedCookie(request, AUTH_STATUS_COOKIE, env.SESSION_SECRET);
        if (statusHash && /^[a-f0-9]{64}$/.test(statusHash)) await store.revokeLineage(statusHash);
      }
    } catch (err) {
      const fields = { exception: exceptionClass(err), request_id: safeRequestId(requestId) };
      if (everywhere) console.error("logout everywhere revocation failed", fields);
      else console.error("logout revocation failed", fields);
      return revocationUnavailable(request, requestId);
    }
  }
  const headers = new Headers({ location });
  if (everywhere) headers.set("cache-control", "no-store, private");
  for (const name of [SESSION_COOKIE, AUTH_STATUS_COOKIE, EXPIRED_WRITE_COOKIE])
    headers.append("set-cookie", clearedCookieHeader(name));
  return new Response(null, { status: 303, headers });
}
