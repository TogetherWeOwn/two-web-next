import { env } from "cloudflare:workers";
import { Context } from "hono";
import type { Env } from "../../../../../src/env";
import { internalErrorHandler } from "../../../../../src/error-responses";
import { publicReadGuard } from "../../../../../src/events/routes-shared";
import { kitAuthStatusResponse } from "../../../../../src/kit-auth-status";
import type { RequestHandler } from "./$types";

const path = "/auth/status";

export const GET: RequestHandler = async ({ request, locals }) => {
  // The hook has already admitted the exact route and assigned a request ID.
  // Share the legacy guard and its error responses before touching cookies.
  const c = new Context<{ Bindings: Env }>(request, { env, path });
  const { requestId } = locals;
  if (requestId !== undefined) c.set("requestId", requestId);
  try {
    const limited = await publicReadGuard(c);
    if (limited) return limited;
    return await kitAuthStatusResponse(request, env, requestId);
  } catch (err) {
    return internalErrorHandler(err, c, path);
  }
};

export const HEAD: RequestHandler = async (event) => new Response(null, await GET(event));

export const prerender = false;
export const trailingSlash = "ignore";
