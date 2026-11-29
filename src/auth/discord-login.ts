import type { Context } from "hono";
import { setSignedCookie } from "hono/cookie";
import { exceptionClass } from "../alerts";
import { authorizeUrl } from "../discord";
import type { Env } from "../env";
import { safeRequestId } from "../http/request-log";
import { rememberLoginNext } from "../return-journey";
import { hashToken, type SessionStore } from "../sessions";
import { AUTH_THROTTLE_PER_MINUTE, throttleGuard } from "../throttle";
import { discordCallbackUri, STATE_COOKIE, STATE_TTL_SECONDS } from "./state";

export async function startDiscordLogin(
  c: Context<{ Bindings: Env }>,
  storeFor: () => Promise<SessionStore>,
): Promise<Response> {
  // Mints the OAuth state and sets its cookie: never cacheable, whatever sits at the edge.
  c.header("cache-control", "no-store, private");
  // throttle:10,1 like the other three OAuth routes (the all-four-routes guard
  // of the legacy OAuth throttle test). The guard degrades to allow without a
  // store, so DB-free leaves stay up.
  const limited = await throttleGuard(c, "login-redirect", AUTH_THROTTLE_PER_MINUTE);
  if (limited) return limited;
  const state = crypto.randomUUID();
  const store = await storeFor().catch((err: unknown) => {
    // The store never materialized, so no journey exists to sweep: one
    // class-only warn joins the signin_failed redirect for triage.
    console.warn("auth login-start store unavailable", {
      exception: exceptionClass(err),
      request_id: safeRequestId(c.get("requestId")),
    });
    return null;
  });
  if (!store) return c.redirect("/?n=signin_failed", 302);
  // No-DDL storeFor connects lazily, so an unreachable database surfaces on
  // first use instead of in storeFor: fail the login the same way, never a 500.
  // Both journey writes sit inside the guard: a transient failure in issue()
  // redirects to signin_failed just like one in sweepExpired().
  try {
    await store.journeys.sweepExpired();
    if (!(await store.journeys.issue(await hashToken(state), "auth")))
      return c.redirect("/?n=signin_failed", 302);
  } catch (err) {
    // A throwing sweep/issue is a store failure, not a refused issue (a
    // false return stays silent above): one class-only warn for triage.
    console.warn("auth login-start journey failed", {
      exception: exceptionClass(err),
      request_id: safeRequestId(c.get("requestId")),
    });
    return c.redirect("/?n=signin_failed", 302);
  }
  // Return journey (legacy login_next): a safe ?next= rides the
  // OAuth round trip in a signed cookie; a hostile value leaves no trace.
  await rememberLoginNext(c, c.req.query("next"));
  await setSignedCookie(c, STATE_COOKIE, state, c.env.SESSION_SECRET, {
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "Lax",
    maxAge: STATE_TTL_SECONDS,
  });
  return c.redirect(authorizeUrl(c.env.DISCORD_CLIENT_ID, discordCallbackUri(c.env), state), 302);
}
