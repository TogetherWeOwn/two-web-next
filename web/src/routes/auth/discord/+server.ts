import { env } from "cloudflare:workers";
import { Context } from "hono";
import { startDiscordLogin } from "../../../../../src/auth/discord-login";
import type { Env } from "../../../../../src/env";
import { internalErrorHandler } from "../../../../../src/error-responses";
import { safeRequestId } from "../../../../../src/http/request-log";
import { storeForEnv } from "../../../../../src/http/session";
import type { RequestHandler } from "./$types";

const path = "/auth/discord";

export const GET: RequestHandler = async ({ request, locals }) => {
  // The Kit hook has already admitted the exact route and assigned an ID.
  const c = new Context<{ Bindings: Env }>(request, { env, path });
  const requestId = safeRequestId(locals.requestId);
  if (requestId !== undefined) c.set("requestId", requestId);
  try {
    return await startDiscordLogin(c, () => storeForEnv(env));
  } catch (err) {
    return internalErrorHandler(err, c, path);
  }
};

export const HEAD: RequestHandler = async (event) => new Response(null, await GET(event));

export const prerender = false;
export const trailingSlash = "ignore";
