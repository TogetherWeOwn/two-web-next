import { exceptionClass } from "../alerts";
import { authorizeUrl } from "../discord";
import type { Env } from "../env";
import { publicRateLimitResponse } from "../error-responses";
import { safeRequestId } from "../http/request-log";
import { signedCookieHeader } from "../http/signed-cookie";
import { loginNextCookie } from "../return-journey";
import { hashToken, type SessionStore } from "../sessions";
import { AUTH_THROTTLE_PER_MINUTE, checkRequestThrottle } from "../throttle";
import { firstQueryValue } from "./discord-redirect";
import { discordCallbackUri, STATE_COOKIE, STATE_TTL_SECONDS } from "./state";

// Mints the OAuth state and sets its cookie: never cacheable, whatever sits at the edge.
function redirect(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ "cache-control": "no-store, private", location });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 302, headers });
}

export async function startDiscordLogin(
  request: Request,
  env: Env,
  storeFor: () => Promise<SessionStore>,
  requestId?: unknown,
): Promise<Response> {
  // throttle:10,1 like the other three OAuth routes (the all-four-routes guard
  // of the legacy OAuth throttle test). The guard degrades to allow without a
  // store, so DB-free leaves stay up.
  const verdict = await checkRequestThrottle(
    request,
    env,
    "login-redirect",
    AUTH_THROTTLE_PER_MINUTE,
  );
  if (verdict.limited) {
    return publicRateLimitResponse(request, env.DISCORD_INVITE_URL, requestId, verdict.retryAfter);
  }
  const state = crypto.randomUUID();
  const store = await storeFor().catch((err: unknown) => {
    // The store never materialized, so no journey exists to sweep: one
    // class-only warn joins the signin_failed redirect for triage.
    console.warn("auth login-start store unavailable", {
      exception: exceptionClass(err),
      request_id: safeRequestId(requestId),
    });
    return null;
  });
  if (!store) return redirect("/?n=signin_failed");
  // No-DDL storeFor connects lazily, so an unreachable database surfaces on
  // first use instead of in storeFor: fail the login the same way, never a 500.
  // Both journey writes sit inside the guard: a transient failure in issue()
  // redirects to signin_failed just like one in sweepExpired().
  try {
    await store.journeys.sweepExpired();
    if (!(await store.journeys.issue(await hashToken(state), "auth")))
      return redirect("/?n=signin_failed");
  } catch (err) {
    // A throwing sweep/issue is a store failure, not a refused issue (a
    // false return stays silent above): one class-only warn for triage.
    console.warn("auth login-start journey failed", {
      exception: exceptionClass(err),
      request_id: safeRequestId(requestId),
    });
    return redirect("/?n=signin_failed");
  }
  // Return journey (legacy login_next): a safe ?next= rides the
  // OAuth round trip in a signed cookie; a hostile value leaves no trace.
  const next = firstQueryValue(new URL(request.url).search, "next");
  return redirect(authorizeUrl(env.DISCORD_CLIENT_ID, discordCallbackUri(env), state), [
    await loginNextCookie(next, env.SESSION_SECRET),
    await signedCookieHeader(STATE_COOKIE, state, env.SESSION_SECRET, STATE_TTL_SECONDS),
  ]);
}
