import type { Context } from "hono";
import type { Env } from "../env";
import { issueLoginSession } from "../http/login-session";
import { storeForEnv } from "../http/session";
import type { DbSessionRow, SessionStore } from "../sessions";
import type { AuthHooks } from "./routes";

export const storeFor: AuthHooks["storeFor"] = (c) => storeForEnv(c.env);
export const authHooks: AuthHooks = { storeFor, issueSession };

/** Hono adapter: the Fetch issuance writes its cookies onto this context. */
export async function issueSession(
  c: Context<{ Bindings: Env }>,
  store: SessionStore,
  row: DbSessionRow,
): Promise<void> {
  const statusCookie = await issueLoginSession(
    {
      request: c.req.raw,
      env: c.env,
      requestId: c.get("requestId"),
      appendCookie: (line) => c.header("set-cookie", line, { append: true }),
    },
    store,
    row,
  );
  // authStatusScript injects the probe only when this flag is set. The flag is
  // untyped context state, as in prepareAuthStatus.
  if (statusCookie) (c as Context<any>).set("authStatusEnabled", true);
}
