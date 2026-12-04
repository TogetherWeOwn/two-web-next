import { env } from "cloudflare:workers";
import { Context } from "hono";
import { dbFor } from "../../../../../src/admin/db";
import { hmacSha256Hex } from "../../../../../src/bot/signer";
import { rateLimitExceeded } from "../../../../../src/errors";
import { accountGameLists } from "../../../../../src/games/account-lists";
import { handleAccountGameList } from "../../../../../src/games/account-list-route";
import { alertEmailStore } from "../../../../../src/games/alert-email";
import {
  alertEmailEnabled,
  alertEmailUrl,
  sendAlertEmail,
} from "../../../../../src/games/alert-email-mail";
import { checkWebThrottle } from "../../../../../src/http/throttle";
import { storeForEnv } from "../../../../../src/http/session";
import { signedCookiePairs, verifySignedCookie } from "../../../../../src/http/signed-cookie";
import { resolveRequestSession } from "../../../../../src/kit-session";
import { SESSION_COOKIE } from "../../../../../src/session-cookie";
import { roleRecheckConfigFor } from "../../../../../src/session-role-refresh";
import { isValidSessionToken } from "../../../../../src/sessions";
import {
  throttleGuard,
  throttleStore,
  WRITE_THROTTLE_PER_MINUTE,
} from "../../../../../src/throttle";
import type { RequestHandler } from "./$types";

const sessionCookie = new Set([SESSION_COOKIE]);

async function database() {
  const db = await dbFor({ env });
  if (!db) throw new Error("Account game lists unavailable");
  return db;
}

const store = async () => accountGameLists(await database());
// Members only, like /profile where the lists render and the redirect lands.
export const POST: RequestHandler = ({ request }) => {
  const c = new Context(request, { env });
  return handleAccountGameList(request, env, {
    principal: async () => {
      const cookies = signedCookiePairs(request.headers.get("cookie"), sessionCookie);
      const wire = cookies.get(SESSION_COOKIE);
      if (!isValidSessionToken(await verifySignedCookie(wire, env.SESSION_SECRET))) return 401;
      // The per-IP bucket runs before session reads and any Discord role recheck.
      const limited = await throttleGuard(c, "account-games", WRITE_THROTTLE_PER_MINUTE);
      if (limited) return limited;
      const auth = await resolveRequestSession(request, {
        sessionSecret: env.SESSION_SECRET,
        store: await storeForEnv(env),
        roleRecheck: roleRecheckConfigFor(env),
      });
      if (auth.status === "unknown") return 503;
      if (auth.status !== "authenticated" || !auth.session) return 401;
      if (!auth.session.member) return 403;
      const id = auth.session.userId;
      const sql = await throttleStore(c);
      if (!sql) throw new Error("Account game list throttle unavailable");
      const key = `account-games-member:${id}`;
      const verdict = await checkWebThrottle(sql, key, WRITE_THROTTLE_PER_MINUTE);
      return verdict.limited ? rateLimitExceeded(c, verdict.retryAfter) : id;
    },
    find: async (slug) => (await store()).find(slug),
    set: async (memberId, igdbId, list) => (await store()).set(memberId, igdbId, list),
    remove: async (memberId, slug) => (await store()).remove(memberId, slug),
    setAlert: async (memberId, slug, alert) =>
      (!alert?.email || alertEmailEnabled(env)) &&
      (await store()).setAlert(memberId, slug, alert, true),
    changeEmail: async (memberId, address) => {
      const secret = env.ALERT_STOP_SECRET;
      const mailer = env.PRICE_ALERT_MAILER;
      if (env.ACCOUNT_GAME_RETENTION_ENABLED !== "true") return false;
      const emails = alertEmailStore(await database());
      if (address === null) {
        await emails.stop({ memberId });
        return true;
      }
      if (!alertEmailEnabled(env) || !secret || !mailer) return false;
      const sql = await throttleStore(c);
      if (!sql) return false;
      const recipient = await hmacSha256Hex(
        secret,
        `price-alert-confirm-limit:${address.toLowerCase()}`,
      );
      if (
        (await checkWebThrottle(sql, `alert-email-member:${memberId}`, 1)).limited ||
        (await checkWebThrottle(sql, `alert-email-recipient:${recipient}`, 1)).limited
      )
        return false;
      const pending = await emails.request(memberId, address);
      if (!pending) return false;
      const confirm = await alertEmailUrl(env.APP_URL, secret, pending.id, pending.expiresAt);
      return (
        (await sendAlertEmail(
          mailer,
          address,
          "Confirm your price alert email",
          `Confirm email price alerts from Together We Own within seven days:\n${confirm}\n\nIf you did not request this, you can ignore this message.`,
          await alertEmailUrl(env.APP_URL, secret, pending.id),
        )) === "sent"
      );
    },
  });
};
