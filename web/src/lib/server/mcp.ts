import type { RequestHandler } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import { mcpUploadErrorBody, unhandledEndpointError } from "../../../../src/error-responses";
import { limitRequestBody } from "../../../../src/http/body-limit";
import { safeRequestId } from "../../../../src/http/request-log";
import { handleMcp } from "../../../../src/mcp/routes";

const routes = [
  { method: "POST", path: "/mcp", enabled: true, reads: "public" },
  { method: "OPTIONS", path: "/mcp", enabled: true, reads: "public" },
] as const;

export function kitMcpFamily() {
  return { flag: env.KIT_ROUTE_MCP, routes };
}

// The hook owns exact routing, host trust and response decoration.
export const respondToMcp: RequestHandler = async ({ request, locals }) => {
  const requestId = safeRequestId(locals.requestId);
  try {
    if (request.method === "POST") {
      const limited = await limitRequestBody(request, "mcp");
      if (!limited.ok) {
        return Response.json(mcpUploadErrorBody(limited.status, requestId), {
          status: limited.status,
          headers: { "cache-control": "no-store, private", vary: "Accept" },
        });
      }
      return await handleMcp(limited.request, env, requestId);
    }
    return await handleMcp(request, env, requestId);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return unhandledEndpointError(error, request, "/mcp", env.DISCORD_INVITE_URL, requestId);
  }
};
