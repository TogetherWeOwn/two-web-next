import { exceptionClass } from "../alerts";
import { authorizeUrl } from "../discord";
import type { Env } from "../env";
import { publicRateLimitResponse } from "../error-responses";
import { safeRequestId } from "../http/request-log";
import { signedCookieHeader } from "../http/signed-cookie";
import { safeNext } from "../join/service";
import { loginIntendedCookie, loginNextCookie } from "../return-journey";
import { hashToken, type SessionStore } from "../sessions";
import { AUTH_THROTTLE_PER_MINUTE, checkRequestThrottle } from "../throttle";
import { firstQueryValue } from "./discord-redirect";
import { discordCallbackUri, STATE_COOKIE, STATE_TTL_SECONDS } from "./state";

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
  const verdict = await checkRequestThrottle(
    request,
    env,
    "login-redirect",
    AUTH_THROTTLE_PER_MINUTE,
  );
  if (verdict.limited) {
    return publicRateLimitResponse(request, requestId, verdict.retryAfter);
  }
  const next = firstQueryValue(new URL(request.url).search, "next");
  // "Try signing in again" carries no destination, so keep it for that retry.
  const failed = async () => {
    const returnTo = safeNext(next);
    const kept = returnTo ? [await loginIntendedCookie(returnTo, env.SESSION_SECRET)] : [];
    return redirect("/?n=signin_failed", kept);
  };
  const state = crypto.randomUUID();
  const store = await storeFor().catch((err: unknown) => {
    console.warn("auth login-start store unavailable", {
      exception: exceptionClass(err),
      request_id: safeRequestId(requestId),
    });
    return null;
  });
  if (!store) return failed();
  try {
    await store.journeys.sweepExpired();
    if (!(await store.journeys.issue(await hashToken(state), "auth"))) return failed();
  } catch (err) {
    console.warn("auth login-start journey failed", {
      exception: exceptionClass(err),
      request_id: safeRequestId(requestId),
    });
    return failed();
  }
  return redirect(authorizeUrl(env.DISCORD_CLIENT_ID, discordCallbackUri(env), state), [
    await loginNextCookie(next, env.SESSION_SECRET),
    await signedCookieHeader(STATE_COOKIE, state, env.SESSION_SECRET, STATE_TTL_SECONDS),
  ]);
}
