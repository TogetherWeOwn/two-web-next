import { env } from "cloudflare:workers";
import { unhandledEndpointError } from "../../../../../src/error-responses";
import { fetchPublicReadGuard } from "../../../../../src/events/routes-shared";
import { kitAuthStatusResponse } from "../../../../../src/kit-auth-status";
import type { RequestHandler } from "./$types";

const path = "/auth/status";

export const GET: RequestHandler = async ({ request, locals }) => {
  // The hook has already admitted the exact route and assigned a request ID.
  // Share the legacy budget and its error responses before touching cookies.
  const { requestId } = locals;
  try {
    const limited = await fetchPublicReadGuard(request, env, requestId);
    if (limited) return limited;
    return await kitAuthStatusResponse(request, env, requestId);
  } catch (err) {
    return unhandledEndpointError(err, request, path, env.DISCORD_INVITE_URL, requestId);
  }
};

export const HEAD: RequestHandler = async (event) => new Response(null, await GET(event));

export const prerender = false;
export const trailingSlash = "ignore";
