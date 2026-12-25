import { readSignedCookie, signedCookieHeader } from "./http/signed-cookie";
import { type Context, type Next } from "./http/context";
import { AUTH_STATUS_COOKIE, AUTH_STATUS_HEADERS, readAuthStatus } from "./http/auth-status";
import { SESSION_TTL_SECONDS, type SessionStore } from "./sessions";

export { AUTH_STATUS_COOKIE };
type Ctx = Context;

/** This signed hash can probe liveness only. It is never accepted as a login token. */
export async function enableAuthStatus(
  c: Ctx,
  store: SessionStore,
  tokenHash: string,
  knownKey?: string | null,
): Promise<void> {
  (await prepareAuthStatus(c, store, tokenHash, knownKey))?.();
}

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

export async function authStatus(c: Ctx, storeFor: () => Promise<SessionStore>): Promise<Response> {
  for (const [name, value] of Object.entries(AUTH_STATUS_HEADERS)) c.header(name, value);
  const { authenticated, status } = await readAuthStatus(
    (name) => readSignedCookie(c.req.raw, name, c.env.SESSION_SECRET),
    storeFor,
    c.get("requestId"),
  );
  return c.json({ authenticated }, status);
}

// Hono post-processing runs after inner guards/audit refusal:
// https://hono.dev/docs/guides/middleware#execution-order
export async function authStatusScript(c: Ctx, next: Next): Promise<void> {
  await next();
  if (
    !c.get("authStatusEnabled") ||
    c.req.method !== "GET" ||
    c.res.status !== 200 ||
    !c.res.headers.get("content-type")?.includes("text/html")
  )
    return;
  const html = await c.res.clone().text();
  c.res = new Response(
    html.includes("</body>")
      ? html.replace(
          "</body>",
          '<script src="/islands/auth-status.js" defer data-testid="auth-tab-sync"></script></body>',
        )
      : html,
    { status: c.res.status, headers: c.res.headers },
  );
}
