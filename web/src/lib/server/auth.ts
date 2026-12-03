import { env } from "cloudflare:workers";
import { opsCrossOriginResponse } from "../../../../src/error-responses";
import { STAGING_APP_URL } from "../../../../src/qa";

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
  return opsCrossOriginResponse(request, env.DISCORD_INVITE_URL, requestId);
}
