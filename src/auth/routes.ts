// The Discord sign-in round trip plus the session-adjacent auth endpoints:
// GET /auth/status, GET /auth/recover, GET /auth/discord/redirect,
// GET /auth/discord, GET /auth/discord/callback, POST /logout and
// POST /auth/qa/:identity.
//
// The caller supplies session storage and issuance at mount time, as it
// does for the join router.
import { type Context, Hono } from "hono";
import { requestBodyLimit } from "../body-limit";
import { isDatabaseUnavailable } from "../db/errors";
import { hasOversizedOAuthParams } from "../oauth-code-state-length";
import { AUTH_STATUS_COOKIE, authStatus } from "../auth-status";
import {
  addGuildMemberDetailed,
  exchangeCode,
  failureMeta,
  fetchUser,
  isProviderOutage,
} from "../discord";
import type { Env } from "../env";
import { publicRateLimitResponse } from "../error-responses";
import { issueLoginSession } from "../http/login-session";
import { clearedCookieHeader, readSignedCookie } from "../http/signed-cookie";
import { safeRequestId } from "../request-log";
import type { QaIdentity } from "../qa";
import { loginIntendedCookie, takeLoginReturn } from "../return-journey";
import { parseModeratorRoleIds, recomputeModerator } from "../roles";
import { type DbSessionRow, hashToken, type SessionStore } from "../sessions";
import {
  AUTH_THROTTLE_PER_MINUTE,
  WRITE_THROTTLE_PER_MINUTE,
  checkRequestThrottle,
  throttle,
} from "../throttle";
import { publicReadGuard } from "../events/routes-shared";
import { expiredWriteCookie, recoveryLanding, takeExpiredWrite } from "../write-recovery";
import { SESSION_COOKIE } from "../session-cookie";
import { startDiscordLogin } from "./discord-login";
import { discordRedirectLocation, firstQueryValue } from "./discord-redirect";
import { admitQaLogin, issueQaLogin } from "./qa-login";
import { signOut, signOutEverywhere } from "./sign-out";
import { discordCallbackUri, STATE_COOKIE } from "./state";

export { SESSION_COOKIE };

type Ctx = Context<{ Bindings: Env }>;

declare module "hono" {
  interface ContextVariableMap {
    /** QA fixture admitted by the /auth/qa/:identity gate (stashed pre-throttle). */
    qaFixture: QaIdentity;
  }
}

export type AuthHooks = {
  storeFor: (c: Ctx) => Promise<SessionStore>;
  issueSession: (c: Ctx, store: SessionStore, row: DbSessionRow) => Promise<void>;
};

export async function completeDiscordLogin(
  request: Request,
  env: Env,
  storeFor: () => Promise<SessionStore>,
  rawRequestId?: unknown,
  // Caller-owned so a thrown failure can still send the cookies set so far.
  headers = new Headers(),
): Promise<Response> {
  const requestId = safeRequestId(rawRequestId);
  // Clears the state cookie and issues the session on success: every outcome is
  // per-visitor, so a shared cache must never keep one.
  headers.set("cache-control", "no-store, private");
  const redirect = (location: string) => {
    // Hono's redirect parity: a stored destination may carry non-Latin-1 text.
    headers.set("location", /[^\x00-\xFF]/.test(location) ? encodeURI(location) : location);
    return new Response(null, { status: 302, headers });
  };
  const { search } = new URL(request.url);
  const code = firstQueryValue(search, "code");
  const state = firstQueryValue(search, "state");
  const oauthError = firstQueryValue(search, "error");
  // Inbound length bound: refuse oversized code/state before throttle spend
  // or any journey consume, exchange, or session work. Refusals keep today's
  // path, so the error param is peeked first and oversized maps to the
  // generic failure. Like every other stray below, an oversized hit leaves
  // the state, next and intended cookies intact for the next real hit.
  if (!oauthError && hasOversizedOAuthParams(code, state)) {
    console.warn("discord sign-in failed", {
      exception: "OversizedOAuthParams",
      request_id: requestId,
    });
    return redirect("/?n=signin_failed");
  }
  const verdict = await checkRequestThrottle(
    request,
    env,
    "login-callback",
    AUTH_THROTTLE_PER_MINUTE,
  );
  if (verdict.limited) {
    return publicRateLimitResponse(request, env.DISCORD_INVITE_URL, requestId, verdict.retryAfter);
  }
  const expected = await readSignedCookie(request, STATE_COOKIE, env.SESSION_SECRET);
  const store = state && state === expected ? await storeFor().catch(() => null) : null;
  const admitted =
    store &&
    (await store.journeys.consume(await hashToken(state!), "auth").catch((err: unknown) => {
      // A classified store outage is not a stray callback. Preserve the
      // shared outage boundary and the unclassified-failure fallback.
      if (isDatabaseUnavailable(err)) throw err;
      return false;
    }));
  if (!admitted || !store) {
    // Stray hit (bad state, bare hit, OAuth error without a matching
    // state, replay after the journey was spent): not the real hit, so
    // consume nothing — the state, next and intended cookies plus the
    // expired-write notice all survive for the next real hit. The visible
    // answer stays the generic failure (an unadmitted denial is a failed
    // sign-in, not the cancelled-consent copy) with zero exchange calls.
    // The one exception is the denied copy, which keys off presentation
    // (a matching state cookie with an acquirable store), not journey
    // admission: a replayed denial keeps the cancelled-consent copy,
    // while a denial that never presented state keeps the generic one.
    if (oauthError === "access_denied" && store) return redirect("/?n=signin_denied");
    return redirect("/?n=signin_failed");
  }
  // Admitted terminal path: consume the return journey exactly once —
  // success, denial and failure all clear it (legacy forget on login_next
  // + url.intended). The failed auto-join re-record below re-sets the
  // intended cookie after this clear.
  const appendCookie = (line: string) => headers.append("set-cookie", line);
  appendCookie(clearedCookieHeader(STATE_COOKIE));
  const { returnTo, cookies } = await takeLoginReturn(request, env.SESSION_SECRET);
  for (const line of cookies) appendCookie(line);
  const { next: expiredWrite, cookie } = await takeExpiredWrite(request, env.SESSION_SECRET);
  appendCookie(cookie);
  // A consent-screen refusal arrives as an `error` param before any code
  // exists. Denied gets its own sentence (the member chose this); any other
  // OAuth error keeps the generic one. Legacy DiscordLoginTest: the
  // error_description is never echoed — we render only our own copy.
  // The denied copy requires a presented state (a matching state cookie
  // with an acquirable store): a denial that never presented state is
  // handled as a stray above with the generic redirect, while a replayed
  // denial keeps the denied copy in the stray branch for the same reason.
  // The journey itself is consumed exactly once above.
  if (oauthError) {
    return redirect(oauthError === "access_denied" ? "/?n=signin_denied" : "/?n=signin_failed");
  }

  if (!code) return redirect("/?n=signin_failed");

  let accessToken: string;
  let user;
  try {
    accessToken = await exchangeCode(
      code,
      env.DISCORD_CLIENT_ID,
      env.DISCORD_CLIENT_SECRET,
      discordCallbackUri(env),
    );
    user = await fetchUser(accessToken);
  } catch (err) {
    // Bounded like the join route: exception class + kind + status, never the
    // message (the token-exchange error body can quote the client secret).
    const meta = failureMeta(err);
    console.warn("discord sign-in failed", {
      exception: meta.exception,
      kind: meta.kind,
      status: meta.status,
      request_id: requestId,
    });
    return redirect(isProviderOutage(meta.kind) ? "/?n=signin_unavailable" : "/?n=signin_failed");
  }

  // Auto-join: a guild join failure never blocks sign-in. The access token is used once here and
  // never stored. An unset binding reads back as undefined (not ""), so a
  // missing token takes the same fail-closed invite-fallback path as a blank one.
  const botBlank = (env.DISCORD_BOT_TOKEN ?? "").trim() === "";
  const add = botBlank
    ? { result: "failed" as const }
    : await addGuildMemberDetailed(
        env.DISCORD_GUILD_ID,
        user.id,
        accessToken,
        env.DISCORD_BOT_TOKEN,
      ).catch(() => ({ result: "transport_failure" as const }));
  const join = add.result;
  // A usable 429 backoff rides to the same redirect as a header; every other
  // path stays headerless even when the provider sent one.
  const joinRetryAfter = add.result === "rate_limited" ? add.retryAfter : undefined;
  if (join !== "joined" && join !== "already_member")
    console.warn("guild auto-join failed", {
      request_id: requestId,
      guild_id: env.DISCORD_GUILD_ID,
      kind: join,
    });

  // Moderator recompute: roles re-read with the bot token against snowflake IDs
  // (never names). A failed lookup fails closed on the flag, never on sign-in.
  const moderator = botBlank
    ? false
    : await recomputeModerator({
        guildId: env.DISCORD_GUILD_ID,
        userId: user.id,
        botToken: env.DISCORD_BOT_TOKEN,
        moderatorRoleIds: parseModeratorRoleIds(env.DISCORD_MODERATOR_ROLE_IDS),
      });

  await issueLoginSession({ request, env, requestId, appendCookie }, store, {
    userId: user.id,
    username: user.global_name ?? user.username,
    avatar: user.avatar,
    member: join === "joined" || join === "already_member",
    moderator,
  });
  // A failed auto-join keeps the recovery landing even when a destination
  // was remembered: the session is a non-member one, so a member-only gate
  // (/profile, /members/*) would answer 403 and swallow the failure
  // explanation (the branded page keeps the invite fallback, but not the
  // reason this join failed). The intended destination is
  // re-recorded for the retry instead of being lost. The consumed
  // expired-write notice is re-set as pending (not restored) alongside it:
  // a pending notice is neither rendered nor consumed by the intermediate
  // join_failed page, so the retry-to-success callback can still consume
  // it and flash the resubmit banner. Successful joins keep the legacy
  // precedence: explicit next, then intended page, then notice.
  if (join !== "joined" && join !== "already_member") {
    if (returnTo) appendCookie(await loginIntendedCookie(returnTo, env.SESSION_SECRET));
    if (expiredWrite) {
      appendCookie(await expiredWriteCookie("pending", expiredWrite, env.SESSION_SECRET));
    }
    if (joinRetryAfter !== undefined) headers.set("Retry-After", String(joinRetryAfter));
    return redirect("/?n=join_failed");
  }
  if (expiredWrite) {
    appendCookie(await expiredWriteCookie("restored", expiredWrite, env.SESSION_SECRET));
  }
  return redirect(returnTo ?? `/?n=${join}`);
}

export function registerLogoutRoutes(app: Hono<{ Bindings: Env }>, hooks: AuthHooks) {
  app.post(
    "/logout",
    // Body cap before the throttle: oversized probes 413 with zero
    // `logout`-bucket spend, even on a spent budget.
    requestBodyLimit("action"),
    throttle("logout", WRITE_THROTTLE_PER_MINUTE),
    (c) => signOut(c, () => hooks.storeFor(c)),
  );

  // Share POST /logout's budget so switching paths buys no extra attempts.
  app.post(
    "/logout/everywhere",
    // Body cap before the throttle: oversized probes 413 with zero
    // `logout`-bucket spend, even on a spent budget.
    requestBodyLimit("action"),
    throttle("logout", WRITE_THROTTLE_PER_MINUTE),
    (c) => signOutEverywhere(c, () => hooks.storeFor(c)),
  );
}

export function registerAuthRoutes(app: Hono<{ Bindings: Env }>, hooks: AuthHooks) {
  // Keep legacy login links on the full app for rollback and encoded aliases.
  app.get("/auth/discord/redirect", (c) => {
    c.header("cache-control", "no-store, private");
    return c.redirect(discordRedirectLocation(c.req.query("next")), 302);
  });

  // Keep the rollback route on the same public-read budget as the Kit binding.
  app.get("/auth/status", async (c) => {
    const limited = await publicReadGuard(c);
    if (limited) return limited;
    return authStatus(c, () => hooks.storeFor(c));
  });

  app.get("/auth/discord", (c) =>
    startDiscordLogin(c.req.raw, c.env, () => hooks.storeFor(c), c.get("requestId")),
  );

  app.get("/auth/discord/callback", async (c) => {
    const headers = new Headers();
    const storeFor = () => hooks.storeFor(c);
    try {
      return await completeDiscordLogin(c.req.raw, c.env, storeFor, c.get("requestId"), headers);
    } catch (err) {
      for (const line of headers.getSetCookie()) c.header("set-cookie", line, { append: true });
      throw err;
    }
  });

  registerLogoutRoutes(app, hooks);

  app.get("/auth/recover", recoveryLanding);

  registerQaAuthRoute(app, hooks);
}

function registerQaAuthRoute(app: Hono<{ Bindings: Env }>, hooks: AuthHooks) {
  // Unknown identities and bad tokens share the staging seam's 404.
  app.post(
    "/auth/qa/:identity",
    async (c, next) => {
      const fixture = await admitQaLogin(c, c.req.param("identity"));
      if (!fixture) return c.notFound();
      c.set("qaFixture", fixture);
      await next();
    },
    // Body cap before the throttle (but after the identity/token gate
    // above): oversized probes from admitted QA callers 413 with zero
    // `qa-login`-bucket spend, even on a spent budget.
    requestBodyLimit("action"),
    throttle("qa-login", AUTH_THROTTLE_PER_MINUTE),
    (c) => issueQaLogin(c, c.get("qaFixture"), hooks),
  );
}
