import { env } from "cloudflare:workers";
import { Context } from "hono";
import { completeDiscordLogin } from "../../../../../../src/auth/discord-callback";
import { authHooks } from "../../../../../../src/auth/session-hooks";
import type { Env } from "../../../../../../src/env";
import { internalErrorHandler } from "../../../../../../src/error-responses";
import { safeRequestId } from "../../../../../../src/http/request-log";
import type { RequestHandler } from "./$types";

const path = "/auth/discord/callback";

export const GET: RequestHandler = async ({ request, locals }) => {
  // The Kit hook has already admitted the exact route and assigned an ID.
  const c = new Context<{ Bindings: Env }>(request, { env, path });
  const requestId = safeRequestId(locals.requestId);
  if (requestId !== undefined) c.set("requestId", requestId);
  try {
    return await completeDiscordLogin(c, authHooks);
  } catch (err) {
    return internalErrorHandler(err, c, path);
  }
};

export const HEAD: RequestHandler = async (event) => new Response(null, await GET(event));

export const prerender = false;
export const trailingSlash = "ignore";
