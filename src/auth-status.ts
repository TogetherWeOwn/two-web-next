import { signedCookieHeader } from "./http/signed-cookie";
import { type Context } from "./http/context";
import { AUTH_STATUS_COOKIE } from "./http/auth-status";
import { SESSION_TTL_SECONDS, type SessionStore } from "./sessions";

export { AUTH_STATUS_COOKIE };
type Ctx = Context;

/**
 * Signs the probe cookie up front and returns a synchronous attach step, for
 * callers that only learn after the handler whether they rendered a document.
 */
export async function prepareAuthStatus(
  c: Ctx,
  store: SessionStore,
  tokenHash: string,
  knownKey?: string | null,
): Promise<(() => void) | null> {
  const key = knownKey === undefined ? await store.statusHash(tokenHash) : knownKey;
  if (!key) return null;
  const cookie = await signedCookieHeader(
    AUTH_STATUS_COOKIE,
    key,
    c.env.SESSION_SECRET,
    SESSION_TTL_SECONDS,
  );
  return () => {
    c.header("set-cookie", cookie, { append: true });
    c.set("authStatusEnabled", true);
  };
}
