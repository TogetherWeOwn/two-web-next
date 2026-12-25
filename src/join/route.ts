import type { Hono } from "hono";
import type { Env } from "../env";
import { safeRequestId } from "../http/request-log";
import { createDiscordJoinCallback } from "./route-callback";
import type { JoinSessionHooks } from "./route-shared";
import { registerJoinStartRoutes } from "./route-start";

export {
  JOIN_NEXT_COOKIE,
  JOIN_SOURCE_COOKIE,
  JOIN_STATE_COOKIE,
  JOURNEY_TTL_SECONDS,
  STATE_TTL_SECONDS,
} from "./route-shared";
export type {
  EnvWithJoin,
  JoinRouteDeps,
  JoinSessionHooks,
} from "./route-shared";

export function registerJoinRoutes(app: Hono<{ Bindings: Env }>, hooks: JoinSessionHooks) {
  registerJoinStartRoutes(app, hooks);
  app.get("/join/callback", async (c) => {
    const completeDiscordJoin = createDiscordJoinCallback(
      () => hooks.storeFor(c),
      (_io, store, row) => hooks.issueSession(c, store, row),
    );
    const response = await completeDiscordJoin({
      request: c.req.raw,
      env: c.env,
      requestId: safeRequestId(c.get("requestId")),
      appendCookie: (line) => c.header("set-cookie", line, { append: true }),
    });
    return c.newResponse(response.body, response);
  });
}
