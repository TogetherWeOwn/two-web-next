import { env } from "cloudflare:workers";
import { unhandledEndpointError } from "../../../../../src/error-responses";
import { safeRequestId } from "../../../../../src/http/request-log";
import { storeForEnv } from "../../../../../src/http/session";
import { startDiscordJoin } from "../../../../../src/join/route-start";
import type { RequestHandler } from "./$types";

const path = "/join/discord";

export const GET: RequestHandler = async ({ request, locals }) => {
  // The Kit hook has already admitted the exact route and assigned an ID.
  const requestId = safeRequestId(locals.requestId);
  try {
    return await startDiscordJoin(request, env, () => storeForEnv(env), requestId);
  } catch (err) {
    return unhandledEndpointError(err, request, path, env.DISCORD_INVITE_URL, requestId);
  }
};

export const HEAD: RequestHandler = async (event) => new Response(null, await GET(event));

export const prerender = false;
export const trailingSlash = "ignore";
