import { env } from "cloudflare:workers";
import { completeDiscordLogin } from "../../../../../../src/auth/routes";
import { unhandledEndpointError } from "../../../../../../src/error-responses";
import { safeRequestId } from "../../../../../../src/http/request-log";
import { storeForEnv } from "../../../../../../src/http/session";
import type { RequestHandler } from "./$types";

const path = "/auth/discord/callback";

export const GET: RequestHandler = async ({ request, locals }) => {
  const requestId = safeRequestId(locals.requestId);
  const headers = new Headers();
  try {
    return await completeDiscordLogin(request, env, () => storeForEnv(env), requestId, headers);
  } catch (err) {
    return unhandledEndpointError(err, request, path, env.DISCORD_INVITE_URL, requestId, headers);
  }
};

export const HEAD: RequestHandler = async (event) => new Response(null, await GET(event));

export const prerender = false;
export const trailingSlash = "ignore";
