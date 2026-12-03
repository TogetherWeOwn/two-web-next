import { env } from "cloudflare:workers";
import { Context } from "hono";
import { dbFor } from "../../../../../src/admin/db";
import { rateLimitExceeded } from "../../../../../src/errors";
import { accountGameLists } from "../../../../../src/games/account-lists";
import { handleAccountGameList } from "../../../../../src/games/account-list-route";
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

async function store() {
  const db = await dbFor({ env });
  if (!db) throw new Error("Account game lists unavailable");
  return accountGameLists(db);
}

// Any signed-in site account may keep its own lists; guild membership is not required.
export const POST: RequestHandler = ({ request }) =>
  handleAccountGameList(request, env, {
    principal: async () => {
      const wire = signedCookiePairs(request.headers.get("cookie"), sessionCookie).get(
        SESSION_COOKIE,
      );
      if (!isValidSessionToken(await verifySignedCookie(wire, env.SESSION_SECRET))) return 401;
      const auth = await resolveRequestSession(request, {
        sessionSecret: env.SESSION_SECRET,
        store: await storeForEnv(env),
        roleRecheck: roleRecheckConfigFor(env),
      });
      if (auth.status === "unknown") return 503;
      return auth.status === "authenticated" && auth.session ? auth.session.userId : 401;
    },
    limit: async (memberId) => {
      const c = new Context(request, { env });
      const limited = await throttleGuard(c, "account-games", WRITE_THROTTLE_PER_MINUTE);
      if (limited) return limited;
      const sql = await throttleStore(c);
      if (!sql) throw new Error("Account game list throttle unavailable");
      const verdict = await checkWebThrottle(
        sql,
        `account-games-member:${memberId}`,
        WRITE_THROTTLE_PER_MINUTE,
      );
      return verdict.limited ? rateLimitExceeded(c, verdict.retryAfter) : null;
    },
    find: async (slug) => (await store()).find(slug),
    set: async (memberId, igdbId, list) => (await store()).set(memberId, igdbId, list),
  });
