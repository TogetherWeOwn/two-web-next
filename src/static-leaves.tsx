import type { Context, Hono } from "hono";
import type { Env } from "./env";
import { vanityRedirects } from "./static-public";

function legacyRedirect(path: keyof typeof vanityRedirects) {
  return (c: Context<{ Bindings: Env }>) => {
    const response = vanityRedirects[path](c.req.raw, c.env, c.get("requestId"));
    return c.newResponse(response.body, response);
  };
}

export function registerStaticLeaves(app: Hono<{ Bindings: Env }>): void {
  app.get("/discord", legacyRedirect("/discord"));
  app.get("/login", legacyRedirect("/login"));
  app.get("/community", legacyRedirect("/community"));
}
