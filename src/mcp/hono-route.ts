import type { Context, Hono } from "hono";
import { requestBodyLimit } from "../body-limit";
import type { Env } from "../env";
import { handleMcp } from "./routes";

function serveMcpRoute(c: Context<{ Bindings: Env }>): Promise<Response> {
  // app.request() in tests can run without a Worker context.
  let executionCtx: ExecutionContext | undefined;
  try {
    executionCtx = c.executionCtx as unknown as ExecutionContext;
  } catch {
    executionCtx = undefined;
  }
  return handleMcp(c.req.raw, c.env, c.get("requestId"), executionCtx);
}

export function registerMcpRoutes(app: Hono<{ Bindings: Env }>): void {
  app.options("/mcp", serveMcpRoute);
  app.post("/mcp", requestBodyLimit("mcp"), serveMcpRoute);
}
