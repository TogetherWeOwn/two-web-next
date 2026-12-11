import { env } from "cloudflare:workers";
import { unhandledEndpointError } from "../../../../../src/error-responses";
import { withFreezeBanner } from "../../../../../src/freeze-banner";
import { safeRequestId } from "../../../../../src/http/request-log";
import { storeForEnv } from "../../../../../src/http/session";
import { createDiscordJoinCallback } from "../../../../../src/join/route-callback";
import { withExpiredWriteBanner } from "../../../../../src/write-recovery";
import type { RequestHandler } from "./$types";

const path = "/join/callback";
const completeDiscordJoin = createDiscordJoinCallback(() => storeForEnv(env));

export const GET: RequestHandler = async ({ request, locals }) => {
  const requestId = safeRequestId(locals.requestId);
  // Carry the cookies already written if the callback fails after admission.
  const headers = new Headers();
  try {
    const response = await completeDiscordJoin({
      request,
      env,
      requestId,
      appendCookie: (line) => headers.append("set-cookie", line),
    });
    for (const cookie of headers.getSetCookie()) response.headers.append("set-cookie", cookie);
    const framed = await withFreezeBanner(request, path, env, response);
    return await withExpiredWriteBanner(request, path, env, framed);
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    return unhandledEndpointError(err, request, path, env.DISCORD_INVITE_URL, requestId, headers);
  }
};

export const HEAD: RequestHandler = async (event) => new Response(null, await GET(event));

export const prerender = false;
export const trailingSlash = "ignore";
