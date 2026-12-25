import { readSignedCookie, signedCookieHeader } from "./http/signed-cookie";
import { type Context } from "./http/context";
import { enableAuthStatus } from "./auth-status";
import type { Env, Session } from "./env";
import { SESSION_COOKIE } from "./session-cookie";
import { hashToken, SESSION_TTL_SECONDS } from "./sessions";
import { readSession, type SessionReadMode, storeForEnv } from "./http/session";

export async function readContextSession(
  c: Context<{ Bindings: Env }>,
  mode: SessionReadMode = true,
): Promise<Session | null> {
  const signed = await readSignedCookie(c.req.raw, SESSION_COOKIE, c.env.SESSION_SECRET);
  const stored = await readSession(signed, c.env, () => storeForEnv(c.env), mode);
  if (!stored) return null;
  const { store, row, renewal } = stored;
  const session = {
    id: row.userId,
    username: row.username,
    avatar: row.avatar,
    member: row.member,
    moderator: row.moderator,
  };
  if (!renewal) return session;
  const { replacement, statusKey } = renewal;
  await enableAuthStatus(c, store, await hashToken(replacement), statusKey);
  c.header(
    "set-cookie",
    await signedCookieHeader(
      SESSION_COOKIE,
      replacement,
      c.env.SESSION_SECRET,
      SESSION_TTL_SECONDS,
    ),
    { append: true },
  );
  return session;
}
