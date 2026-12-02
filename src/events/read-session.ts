import type { Env, Session } from "../env";
import { AUTH_STATUS_COOKIE } from "../http/auth-status";
import { readSignedSession } from "../http/session";
import { signedCookieHeader } from "../http/signed-cookie";
import { SESSION_COOKIE } from "../session-cookie";
import { SESSION_TTL_SECONDS } from "../sessions";

export async function readEventSession(
  request: Request,
  env: Env,
  headers: Headers,
  rotate: boolean,
): Promise<Session | null> {
  const stored = await readSignedSession(request, env, rotate);
  if (!stored) return null;

  const { row, renewal } = stored;
  if (renewal) {
    const secret = env.SESSION_SECRET;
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
