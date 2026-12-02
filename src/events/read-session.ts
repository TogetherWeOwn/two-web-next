import type { Env, Session } from "../env";
import { AUTH_STATUS_COOKIE } from "../http/auth-status";
import { readSession, storeForEnv } from "../http/session";
import { signedCookieHeader, signedCookiePairs, verifySignedCookie } from "../http/signed-cookie";
import { SESSION_COOKIE } from "../session-cookie";
import { SESSION_TTL_SECONDS } from "../sessions";

const SESSION_COOKIE_NAMES: ReadonlySet<string> = new Set([SESSION_COOKIE]);

export async function readEventSession(
  request: Request,
  env: Env,
  headers: Headers,
  rotate: boolean,
): Promise<Session | null> {
  const cookie = request.headers.get("cookie");
  if (!cookie) return null;
  const secret = env.SESSION_SECRET;
  const encoded = signedCookiePairs(cookie, SESSION_COOKIE_NAMES);
  const signed = await verifySignedCookie(encoded.get(SESSION_COOKIE), secret, "hono");
  const stored = await readSession(signed, env, () => storeForEnv(env), rotate);
  if (!stored) return null;

  const { row, renewal } = stored;
  if (renewal) {
    const { replacement, statusKey } = renewal;
    if (statusKey) {
      headers.append(
        "set-cookie",
        await signedCookieHeader(AUTH_STATUS_COOKIE, statusKey, secret, SESSION_TTL_SECONDS),
      );
    }
    headers.append(
      "set-cookie",
      await signedCookieHeader(SESSION_COOKIE, replacement, secret, SESSION_TTL_SECONDS),
    );
  }
  return {
    id: row.userId,
    username: row.username,
    avatar: row.avatar,
    member: row.member,
    moderator: row.moderator,
  };
}
