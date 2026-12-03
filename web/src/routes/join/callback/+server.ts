import { env } from "cloudflare:workers";
import { Context } from "hono";
import { authHooks } from "../../../../../src/auth/session-hooks";
import type { Env } from "../../../../../src/env";
import { internalErrorHandler } from "../../../../../src/error-responses";
import { withFreezeBanner } from "../../../../../src/freeze-banner";
import { safeRequestId } from "../../../../../src/http/request-log";
import { createDiscordJoinCallback } from "../../../../../src/join/route-callback";
import { renderJoinRecovery } from "../../../../../src/recovery-hono";
import { withExpiredWriteBanner } from "../../../../../src/write-recovery";
import type { RequestHandler } from "./$types";

const path = "/join/callback";
const completeDiscordJoin = createDiscordJoinCallback(authHooks, renderJoinRecovery);

export const GET: RequestHandler = async ({ request, locals }) => {
  // Kit has admitted the exact route. Keep the raw method for the banner gates.
  const c = new Context<{ Bindings: Env }>(request, { env, path });
  const requestId = safeRequestId(locals.requestId);
  if (requestId !== undefined) c.set("requestId", requestId);
  try {
    c.res = await completeDiscordJoin(c);
    const framed = await withFreezeBanner(request, path, env, c.res);
    return await withExpiredWriteBanner(request, path, env.SESSION_SECRET, framed);
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    c.res = await internalErrorHandler(err, c, path);
    return c.res;
  }
};

export const HEAD: RequestHandler = async (event) => new Response(null, await GET(event));

export const prerender = false;
export const trailingSlash = "ignore";
