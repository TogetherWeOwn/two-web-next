import { env } from "cloudflare:workers";
import { dbFor } from "../../../../src/admin/db";
import { publicRateLimitResponse } from "../../../../src/error-responses";
import { accountGameLists } from "../../../../src/games/account-lists";
import { checkWebThrottle } from "../../../../src/http/throttle";
import { storeForEnv } from "../../../../src/http/session";
import { signedCookiePairs, verifySignedCookie } from "../../../../src/http/signed-cookie";
import { resolveRequestSession } from "../../../../src/kit-session";
import { SESSION_COOKIE } from "../../../../src/session-cookie";
import { roleRecheckConfigFor } from "../../../../src/session-role-refresh";
import { isValidSessionToken } from "../../../../src/sessions";
import {
  checkRequestThrottle,
  throttleStore,
  WRITE_THROTTLE_PER_MINUTE,
} from "../../../../src/throttle";

const sessionCookie = new Set([SESSION_COOKIE]);

export async function accountDatabase() {
  const db = await dbFor({ env });
  if (!db) throw new Error("Account game lists unavailable");
  return db;
}

export const accountGameStore = async () => accountGameLists(await accountDatabase());

/** The signed-in member writing their own game lists, or the refusal to send instead. */
export async function accountMember(request: Request): Promise<string | number | Response> {
  const cookies = signedCookiePairs(request.headers.get("cookie"), sessionCookie);
  const wire = cookies.get(SESSION_COOKIE);
  if (!isValidSessionToken(await verifySignedCookie(wire, env.SESSION_SECRET))) return 401;
  const ip = await checkRequestThrottle(request, env, "account-games", WRITE_THROTTLE_PER_MINUTE);
  if (ip.limited) return publicRateLimitResponse(request, undefined, ip.retryAfter);
  const auth = await resolveRequestSession(request, {
    sessionSecret: env.SESSION_SECRET,
    store: await storeForEnv(env),
    roleRecheck: roleRecheckConfigFor(env),
  });
  if (auth.status === "unknown") return 503;
  if (auth.status !== "authenticated" || !auth.session) return 401;
  if (!auth.session.member) return 403;
  const id = auth.session.userId;
  const sql = await throttleStore({ env });
  if (!sql) throw new Error("Account game list throttle unavailable");
  const key = `account-games-member:${id}`;
  const verdict = await checkWebThrottle(sql, key, WRITE_THROTTLE_PER_MINUTE);
  return verdict.limited ? publicRateLimitResponse(request, undefined, verdict.retryAfter) : id;
}
