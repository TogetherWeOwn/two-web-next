import type { Hono } from "hono";
import { requestBodyLimit } from "../body-limit";
import type { Env } from "../env";
import { AGENT_EVENTS_PATH, handleAgentEvents } from "./handler";

export function registerAgentEventsRoute(app: Hono<{ Bindings: Env }>) {
  app.post(AGENT_EVENTS_PATH, requestBodyLimit("agent"), (c) =>
    handleAgentEvents(c.req.raw, c.env, c.get("requestId"), (work) =>
      c.executionCtx.waitUntil(work),
    ),
  );
}
