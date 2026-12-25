import { firstQueryValue } from "../auth/discord-redirect";
import { DiscordError, exchangeCode, failureMeta, fetchUser } from "../discord";
import { isDatabaseUnavailable } from "../db/errors";
import { hasOversizedOAuthParams } from "../oauth-code-state-length";
import { publicRateLimitResponse } from "../error-responses";
import { issueLoginSession, type LoginSessionIo } from "../http/login-session";
import { clearedCookieHeader, readSignedCookie } from "../http/signed-cookie";
import { renderSitePage } from "../site-page";
import { joinResultCookie } from "../return-journey";
import { parseModeratorRoleIds, recomputeModerator } from "../roles";
import { type DbSessionRow, hashToken, type SessionStore } from "../sessions";
import { expiredWriteCookie, takeExpiredWrite } from "../write-recovery";
import { finishJoin, liveBotAdd, recordAttempt, safeNext, sanitizeSource } from "./service";
import {
  JOIN_NEXT_COOKIE,
  JOIN_SOURCE_COOKIE,
  JOIN_STATE_COOKIE,
  joinRedirectUri,
  joinStoreFor,
  joinThrottleVerdict,
  type EnvWithJoin,
} from "./route-shared";

export function createDiscordJoinCallback(
  storeFor: () => Promise<SessionStore>,
  issueSession: (
    io: LoginSessionIo,
    store: SessionStore,
    row: DbSessionRow,
  ) => Promise<boolean | void> = issueLoginSession,
) {
  return async (io: LoginSessionIo): Promise<Response> => {
    const { request, env, requestId, appendCookie } = io;
    const { search } = new URL(request.url);
    const code = firstQueryValue(search, "code");
    const state = firstQueryValue(search, "state");
    const oauthError = firstQueryValue(search, "error");
    const oversizedParams = !oauthError && hasOversizedOAuthParams(code, state);
    if (!oversizedParams) {
      const verdict = await joinThrottleVerdict(request, env, requestId);
      if (verdict.limited) {
        return publicRateLimitResponse(request, requestId, verdict.retryAfter);
      }
    }
    const sql = await joinStoreFor(env);
    if (oversizedParams && sql) {
      // postgres clients connect lazily. Preserve the throttle's classified
      // outage 503 without counting, locking, inserting or pruning any hits.
      // Like the throttle check, an unclassified query failure does not refuse.
      await sql`SELECT 1`.catch((err: unknown) => {
        if (isDatabaseUnavailable(err)) throw err;
      });
    }
    const source = sanitizeSource(
      await readSignedCookie(request, JOIN_SOURCE_COOKIE, env.SESSION_SECRET),
    );
    const next = safeNext(await readSignedCookie(request, JOIN_NEXT_COOKIE, env.SESSION_SECRET));
    const retryUrl =
      next && source
        ? `/join/discord?next=${encodeURIComponent(next)}&source=${encodeURIComponent(source)}`
        : next
          ? `/join/discord?next=${encodeURIComponent(next)}`
          : source
            ? `/join/discord?source=${encodeURIComponent(source)}`
            : "/join/discord";
    const recover = async (title: string, message: string, status: 200 | 503 = 200) => {
      const body = await renderSitePage({
        kind: "recovery",
        recovery: {
          title,
          message,
          retryUrl,
          retryLabel: "Try again",
          supportReference: requestId,
        },
      });
      return new Response(body, {
        status,
        headers: {
          "cache-control": "no-store, private",
          "content-type": "text/html; charset=UTF-8",
        },
      });
    };

    const expected = await readSignedCookie(request, JOIN_STATE_COOKIE, env.SESSION_SECRET);
    if (oversizedParams) {
      console.warn("discord token exchange failed on the join journey", {
        exception: "OversizedOAuthParams",
        source,
        outcome: "expired",
        request_id: requestId,
      });
      return recover(
        "Join link expired",
        "That join link expired. Approvals last ten minutes — try again below.",
      );
    }
    const store =
      state && expected && state === expected ? await storeFor().catch(() => null) : null;
    const admitted =
      store &&
      (await store.journeys.consume(await hashToken(state!), "join").catch((err: unknown) => {
        if (isDatabaseUnavailable(err)) throw err;
        return false;
      }));

    if (admitted) {
      appendCookie(clearedCookieHeader(JOIN_STATE_COOKIE));
      appendCookie(clearedCookieHeader(JOIN_SOURCE_COOKIE));
      appendCookie(clearedCookieHeader(JOIN_NEXT_COOKIE));
    }

    if (admitted && oauthError) {
      const denied = oauthError === "access_denied";
      await recordAttempt(sql, {
        outcome: "denied",
        source,
        requestId: requestId ?? null,
        discordId: null,
      });
      return recover(
        denied ? "Join cancelled" : "Join didn't complete",
        denied
          ? "You cancelled the Discord approval, so we couldn't add you to the server. Try again, or use the invite link below."
          : "Discord didn't complete the approval. Try again, or use the invite link below.",
      );
    }

    if (!admitted || !store || !code) {
      console.warn("discord token exchange failed on the join journey", {
        exception: "InvalidState",
        source,
        outcome: "expired",
        request_id: requestId,
      });
      if (admitted)
        await recordAttempt(sql, {
          outcome: "error",
          source,
          requestId: requestId ?? null,
          discordId: null,
        });
      if (oauthError === "access_denied") {
        return recover(
          "Join cancelled",
          "You cancelled the Discord approval, so we couldn't add you to the server. Try again, or use the invite link below.",
        );
      }
      return recover(
        "Join link expired",
        "That join link expired. Approvals last ten minutes — try again below.",
      );
    }

    let accessToken: string;
    let user;
    try {
      accessToken = await exchangeCode(
        code,
        env.DISCORD_CLIENT_ID,
        env.DISCORD_CLIENT_SECRET,
        joinRedirectUri(env),
      );
      user = await fetchUser(accessToken);
    } catch (err) {
      const meta = failureMeta(err);
      const outcome = meta.kind === "expired_grant" ? "expired" : "error";
      console.warn("discord token exchange failed on the join journey", {
        exception: meta.exception,
        kind: meta.kind,
        status: meta.status,
        source,
        outcome,
        request_id: requestId,
      });
      await recordAttempt(sql, {
        outcome: "error",
        source,
        requestId: requestId ?? null,
        discordId: null,
      });
      if (outcome === "expired") {
        return recover(
          "Join approval expired",
          "That Discord approval expired. Try again or use the invite below.",
        );
      }
      const discordErr = err instanceof DiscordError ? err : null;
      const throttled = discordErr?.kind === "rate_limited";
      const recovery = await recover(
        throttled ? "Discord throttled the approval" : "Discord is unreachable",
        throttled
          ? "Discord is rate-limiting approvals right now. Wait a moment, then try again below, or use the invite link."
          : "We couldn't reach Discord to complete the join. Try again in a moment, or use the invite link below.",
        503,
      );
      const retryAfter = throttled ? discordErr?.retryAfter : undefined;
      if (retryAfter !== undefined) recovery.headers.set("Retry-After", String(retryAfter));
      return recovery;
    }

    const deps = (env as EnvWithJoin).JOIN_DEPS;
    const bot = deps?.bot ? deps.bot(env.DISCORD_BOT_TOKEN) : liveBotAdd(env.DISCORD_BOT_TOKEN);
    const done = await finishJoin(bot, env.DISCORD_GUILD_ID, user.id, accessToken, next);
    if (done.kind === "recoverable") {
      await recordAttempt(sql, {
        outcome: done.outcome,
        source,
        requestId: done.requestId,
        discordId: user.id,
      });
      if (done.outcome === "rate_limited") {
        const recovery = await recover(
          "Discord throttled the automatic add",
          "Discord is rate-limiting automatic adds right now. Wait a moment, then try again below, or use the invite link.",
          503,
        );
        if (done.retryAfter !== undefined)
          recovery.headers.set("Retry-After", String(done.retryAfter));
        return recovery;
      }
      return recover(
        "We couldn't add you automatically",
        "You're nearly there — use the invite link below to join the server directly.",
      );
    }

    await recordAttempt(sql, {
      outcome: done.outcome,
      source,
      requestId: done.requestId,
      discordId: done.discordId,
    });

    const moderator = await recomputeModerator({
      guildId: env.DISCORD_GUILD_ID,
      userId: user.id,
      botToken: env.DISCORD_BOT_TOKEN,
      moderatorRoleIds: parseModeratorRoleIds(env.DISCORD_MODERATOR_ROLE_IDS),
    });
    await issueSession(io, store, {
      userId: user.id,
      username: user.global_name ?? user.username,
      avatar: user.avatar,
      member: true,
      moderator,
    });
    if (done.outcome === "added" || done.outcome === "already_member") {
      appendCookie(await joinResultCookie(done.outcome, env.SESSION_SECRET));
    }
    const { next: expiredWrite } = await takeExpiredWrite(request, env.SESSION_SECRET);
    if (expiredWrite) {
      appendCookie(await expiredWriteCookie("restored", expiredWrite, env.SESSION_SECRET));
    }
    const location = /[^\x00-\xFF]/.test(done.redirect) ? encodeURI(done.redirect) : done.redirect;
    return new Response(null, { status: 302, headers: { location } });
  };
}
