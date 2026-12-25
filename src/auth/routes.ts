import { type Context, Hono } from "hono";
import { exceptionClass } from "../alerts";
import { requestBodyLimit } from "../body-limit";
import { isDatabaseQueryCancellation, isDatabaseUnavailable } from "../db/errors";
import { RosterTimeout } from "../db/roster";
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
import { hasAccount, issueLoginSession } from "../http/login-session";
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
import { expiredWriteCookie, takeExpiredWrite } from "../write-recovery";
import { SESSION_COOKIE } from "../session-cookie";
import { startDiscordLogin } from "./discord-login";
import { discordRedirectLocation, firstQueryValue } from "./discord-redirect";
import { admitQaLogin, qaSession } from "./qa-login";
import { signOut } from "./sign-out";
import { discordCallbackUri, STATE_COOKIE } from "./state";

export { SESSION_COOKIE };

type Ctx = Context<{ Bindings: Env }>;

declare module "hono" {
  interface ContextVariableMap {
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
  headers = new Headers(),
): Promise<Response> {
  const requestId = safeRequestId(rawRequestId);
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
    return publicRateLimitResponse(request, requestId, verdict.retryAfter);
  }
  const expected = await readSignedCookie(request, STATE_COOKIE, env.SESSION_SECRET);
  const store = state && state === expected ? await storeFor().catch(() => null) : null;
  const admitted =
    store &&
    (await store.journeys.consume(await hashToken(state!), "auth").catch((err: unknown) => {
      if (isDatabaseUnavailable(err)) throw err;
      return false;
    }));
  if (!admitted || !store) {
    if (oauthError === "access_denied" && store) return redirect("/?n=signin_denied");
    return redirect("/?n=signin_failed");
  }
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
    const meta = failureMeta(err);
    console.warn("discord sign-in failed", {
      exception: meta.exception,
      kind: meta.kind,
      status: meta.status,
      request_id: requestId,
    });
    return redirect(isProviderOutage(meta.kind) ? "/?n=signin_unavailable" : "/?n=signin_failed");
  }

  const keepForRetry = async () => {
    if (returnTo) appendCookie(await loginIntendedCookie(returnTo, env.SESSION_SECRET));
    if (expiredWrite) {
      appendCookie(await expiredWriteCookie("pending", expiredWrite, env.SESSION_SECRET));
    }
  };

  // First-time visitors agree on /join before we save them or add them to Discord.
  const known = await hasAccount(env, user.id).catch(async (err: unknown) => {
    const details = { request_id: requestId, exception: exceptionClass(err) };
    // A slow lookup leaves us unsure, so treat them as new. Join also signs in returning members.
    if (isDatabaseQueryCancellation(err) || err instanceof RosterTimeout) {
      console.warn("account lookup timed out", details);
      return false;
    }
    await keepForRetry();
    if (isDatabaseUnavailable(err)) throw err;
    console.warn("account lookup failed", details);
    return null;
  });
  if (known === null) return redirect("/?n=signin_failed");
  if (!known) {
    if (expiredWrite) {
      appendCookie(await expiredWriteCookie("pending", expiredWrite, env.SESSION_SECRET));
    }
    return redirect(returnTo ? `/join?next=${encodeURIComponent(returnTo)}` : "/join");
  }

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
  const joinRetryAfter = add.result === "rate_limited" ? add.retryAfter : undefined;
  if (join !== "joined" && join !== "already_member")
    console.warn("guild auto-join failed", {
      request_id: requestId,
      guild_id: env.DISCORD_GUILD_ID,
      kind: join,
    });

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
  if (join !== "joined" && join !== "already_member") {
    await keepForRetry();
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
    requestBodyLimit("action"),
    throttle("logout", WRITE_THROTTLE_PER_MINUTE),
    (c) => signOut(c.req.raw, c.env, () => hooks.storeFor(c), "/logout", c.get("requestId")),
  );

  app.post(
    "/logout/everywhere",
    requestBodyLimit("action"),
    throttle("logout", WRITE_THROTTLE_PER_MINUTE),
    (c) =>
      signOut(c.req.raw, c.env, () => hooks.storeFor(c), "/logout/everywhere", c.get("requestId")),
  );
}

export function registerAuthRoutes(app: Hono<{ Bindings: Env }>, hooks: AuthHooks) {
  app.get("/auth/discord/redirect", (c) => {
    c.header("cache-control", "no-store, private");
    return c.redirect(discordRedirectLocation(c.req.query("next")), 302);
  });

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

  registerQaAuthRoute(app, hooks);
}

function registerQaAuthRoute(app: Hono<{ Bindings: Env }>, hooks: AuthHooks) {
  app.post(
    "/auth/qa/:identity",
    async (c, next) => {
      const fixture = await admitQaLogin(c.req.raw, c.env, c.req.param("identity"));
      if (!fixture) return c.notFound();
      c.set("qaFixture", fixture);
      await next();
    },
    requestBodyLimit("action"),
    throttle("qa-login", AUTH_THROTTLE_PER_MINUTE),
    async (c) => {
      const store = await hooks.storeFor(c);
      await hooks.issueSession(c, store, qaSession(c.get("qaFixture")));
      return c.body(null, 204);
    },
  );
}
