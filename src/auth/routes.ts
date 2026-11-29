// The Discord sign-in round trip plus the session-adjacent auth endpoints:
// GET /auth/status, GET /auth/recover, GET /auth/discord/redirect,
// GET /auth/discord, GET /auth/discord/callback, POST /logout and
// POST /auth/qa/:identity.
//
// The caller supplies session storage and issuance at mount time, as it
// does for the join router.
import { type Context, Hono } from "hono";
import { requestBodyLimit } from "../body-limit";
import { AUTH_STATUS_COOKIE, authStatus } from "../auth-status";
import type { Env } from "../env";
import {
  QA_HEADER,
  qaEnabled,
  qaIdentity,
  qaTokenMatches,
  refundQaAttempt,
  takeQaAttempt,
  type QaIdentity,
} from "../qa";
import type { DbSessionRow, SessionStore } from "../sessions";
import {
  AUTH_THROTTLE_PER_MINUTE,
  WRITE_THROTTLE_PER_MINUTE,
  clientKey,
  throttle,
} from "../throttle";
import { publicReadGuard } from "../events/routes-shared";
import { recoveryLanding } from "../write-recovery";
import { SESSION_COOKIE } from "../session-cookie";
import { completeDiscordLogin } from "./discord-callback";
import { startDiscordLogin } from "./discord-login";
import { discordRedirectLocation } from "./discord-redirect";
import { signOut, signOutEverywhere } from "./sign-out";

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

  app.get("/auth/discord", (c) => startDiscordLogin(c, () => hooks.storeFor(c)));

  app.get("/auth/discord/callback", (c) => completeDiscordLogin(c, hooks));

  registerLogoutRoutes(app, hooks);

  app.get("/auth/recover", recoveryLanding);

  registerQaAuthRoute(app, hooks);
}

export function registerQaAuthRoute(app: Hono<{ Bindings: Env }>, hooks: AuthHooks) {
  // Staging-only QA seam. 404 everywhere that is not the staging host with
  // QA_AUTH_TOKEN set. Unknown identity and bad token are byte-identical 404s.
  app.post(
    "/auth/qa/:identity",
    async (c, next) => {
      if (!qaEnabled(c.env.APP_URL, c.env.QA_AUTH_TOKEN)) return c.notFound();
      await next();
    },
    // Identity/token gate BEFORE the throttle (S4): unauthenticated probes 404
    // here without consuming the shared qa-login counter, so a probe flood can
    // never lock out legitimate QA logins. Same shape as /__probe/alert
    // (src/alert-probe.ts): only gated requests reach the throttle below. The
    // gate stashes the admitted fixture for the handler, so the handler issues
    // the session with no re-check to cover (a handler re-check would be an
    // uncoverable branch: the gate already admits only valid pairs).
    async (c, next) => {
      const fixture = qaIdentity(c.req.param("identity") ?? "");
      if (!fixture) return c.notFound();
      // Failed guesses drain a per-client attempt budget (src/qa.ts): a
      // presented token takes an attempt before the digest compare and a
      // match refunds it, so a guess flood throttles itself — with this
      // same 404, and still without touching the shared qa-login counter
      // below. A request presenting no token takes no attempt.
      const presented = c.req.header(QA_HEADER) ?? "";
      const client = clientKey(c);
      if (presented && !takeQaAttempt(client)) return c.notFound();
      const ok = await qaTokenMatches(c.env.QA_AUTH_TOKEN, presented);
      if (!ok) return c.notFound();
      if (presented) refundQaAttempt(client);
      c.set("qaFixture", fixture);
      await next();
    },
    // Body cap before the throttle (but after the identity/token gate
    // above): oversized probes from admitted QA callers 413 with zero
    // `qa-login`-bucket spend, even on a spent budget.
    requestBodyLimit("action"),
    throttle("qa-login", AUTH_THROTTLE_PER_MINUTE),
    async (c) => {
      const fixture = c.get("qaFixture");
      const store = await hooks.storeFor(c);
      await hooks.issueSession(c, store, {
        userId: fixture.discordId,
        username: fixture.username,
        avatar: null,
        member: true,
        moderator: fixture.moderator,
      });
      return c.body(null, 204);
    },
  );
}
