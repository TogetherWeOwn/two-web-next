import { env } from "cloudflare:workers";
import { Context } from "hono";
import type { Env } from "../../../../src/env";
import { STAGING_APP_URL } from "../../../../src/qa";
import { crossOriginRefusal } from "../../../../src/same-origin";

const KIT_AUTH_ROUTES = [
  { method: "GET", path: "/auth/status" },
  { method: "GET", path: "/auth/discord/redirect" },
  { method: "GET", path: "/auth/discord" },
  { method: "GET", path: "/auth/discord/callback" },
  { method: "GET", path: "/join/discord" },
  { method: "GET", path: "/join/callback" },
  { method: "POST", path: "/logout" },
  { method: "POST", path: "/logout/everywhere" },
].map((route) => ({ ...route, enabled: true, reads: "public" }) as const);

const KIT_QA_AUTH_ROUTE = {
  method: "POST",
  path: "/auth/qa/:identity",
  enabled: true,
  reads: "public",
  dynamic: {
    id: "/auth/qa/[identity]",
    // Match the path shape without inspecting the identity or token. The shared
    // handler returns the same 404 for guesses and unknown fixture names.
    matches: (raw: string, decoded: string) => raw === decoded && /^\/auth\/qa\/[^/%]+$/.test(raw),
  },
} as const;

export function kitAuthRoutes(appUrl: string) {
  return appUrl === STAGING_APP_URL ? [...KIT_AUTH_ROUTES, KIT_QA_AUTH_ROUTE] : KIT_AUTH_ROUTES;
}

export function authOriginRefusal(request: Request, requestId: string) {
  const c = new Context<{ Bindings: Env }>(request, {
    env,
    path: new URL(request.url).pathname,
  });
  c.set("requestId", requestId);
  return crossOriginRefusal(c);
}
