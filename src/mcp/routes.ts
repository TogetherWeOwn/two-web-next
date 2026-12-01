// Stateless public read-only MCP at POST /mcp (B2), served by the pinned
// agents/mcp/server createMcpHandler. Exact path only: the handler 404s any
// other pathname, and only POST (tool traffic) and OPTIONS (CORS preflight)
// are registered — GET/PUT/PATCH/DELETE fall through to Hono's 404 or the
// global same-origin guard, which is not relaxed for this slice.
//
// The same-origin exemption for POST /mcp (src/same-origin.ts) is an exact
// method+path entry like the agent-ingress one: remote MCP clients cannot
// send our Origin, so the handler itself enforces the MCP DNS-rebinding
// policy (present browser Origins must be localhost-class; Origin-less
// non-browser clients stay valid) behind the TrustHosts Host pin. Cookies
// are never read here: the tools close over env + the published-only reads,
// never a session, so a cookie cannot change the result.
import { createMcpHandler } from "agents/mcp/server";
import { dbFor } from "../admin/db";
import { alertRequestError } from "../alerts";
import type { Env } from "../env";
import { clampOutageRetryAfter, mcpTransportErrorBody } from "../error-responses";
import { checkPublicReadBudget } from "../events/routes-shared";
import { safeRequestId } from "../http/request-log";
import { parseRetryAfterSeconds } from "../jobs/retry-delay";
import { createPublicMcpServer } from "./server";

function isBatch(text: string): boolean {
  try {
    return Array.isArray(JSON.parse(text));
  } catch {
    // The SDK handles malformed JSON with its protocol error.
    return false;
  }
}

/**
 * One stateless handler per request: the tool factory closes over this
 * request's env and database handle, so no cross-request state can leak
 * through a shared server. The factory still builds an isolated McpServer
 * per call, exactly as the Agents SDK requires for concurrent requests.
 */
function serveMcp(
  request: Request,
  env: Env,
  requestId: string | undefined,
  executionCtx?: ExecutionContext,
): Promise<Response> {
  // The database resolves inside the factory so OPTIONS preflights never
  // open one; event tools report unavailable when it resolves to null.
  // No onerror hook: the SDK calls it for ordinary client protocol
  // rejections (bad body, bad MCP-Protocol-Version, missing _meta) as well
  // as server faults, and every other route keeps 4xx silent. Alerting
  // there would let anonymous callers page ops via the tail /mcp alert
  // route. Factory failures (dbFor/createPublicMcpServer throwing) are the
  // only server faults that bypass app.onError here, so alert on those
  // directly; tool errors already alert inside the tools.
  const handler = createMcpHandler(
    async () => {
      try {
        return createPublicMcpServer({ env, db: await dbFor({ env }), requestId });
      } catch (err) {
        alertRequestError(err, { method: "POST", route: "/mcp", requestId });
        throw err;
      }
    },
    {
      route: "/mcp",
    },
  );
  // Kit has no verified OAuth context. Keep the HTTP correlation ID in
  // the factory closure, separate from the SDK's auth context.
  return executionCtx ? handler(request, env, executionCtx) : handler.fetch(request);
}

/** Shared transport after each adapter has bounded its POST upload. */
export async function handleMcp(
  request: Request,
  env: Env,
  httpRequestId: unknown,
  executionCtx?: ExecutionContext,
): Promise<Response> {
  const requestId = safeRequestId(httpRequestId);
  if (request.method === "OPTIONS") return serveMcp(request, env, requestId, executionCtx);

  // Spend one public-read hit before parsing, including for rejected batches.
  const verdict = await checkPublicReadBudget(request, env);
  if (verdict.limited) {
    const seconds = parseRetryAfterSeconds(String(clampOutageRetryAfter(verdict.retryAfter))) ?? 60;
    return Response.json(
      mcpTransportErrorBody(
        `Too many requests. Try again in ${seconds} seconds.`,
        "Wait for Retry-After, then retry.",
        requestId,
      ),
      {
        status: 429,
        headers: {
          "retry-after": String(seconds),
          "cache-control": "no-store, private",
          vary: "Accept",
        },
      },
    );
  }

  let body: string;
  try {
    body = await request.text();
  } catch {
    return serveMcp(request, env, requestId, executionCtx);
  }
  // Reject batches (removed in MCP 2025-06-18) so one hit buys at most one call.
  if (isBatch(body)) {
    return Response.json(
      mcpTransportErrorBody(
        "Invalid Request: batched requests are not supported.",
        "Send one request per POST and retry.",
        requestId,
      ),
      { status: 400 },
    );
  }
  const replay = new Request(request, { body, duplex: "half" } as RequestInit);
  return serveMcp(replay, env, requestId, executionCtx);
}
