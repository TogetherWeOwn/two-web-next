import { opsCrossOriginResponse } from "../../../../src/error-responses";

const sessionRoutes = [
  { method: "GET", path: "/auth/status" },
  { method: "GET", path: "/auth/discord/redirect" },
  { method: "GET", path: "/auth/discord" },
  { method: "GET", path: "/auth/discord/callback" },
  { method: "GET", path: "/join/discord" },
  { method: "GET", path: "/join/callback" },
  { method: "POST", path: "/logout" },
  { method: "POST", path: "/logout/everywhere" },
].map((route) => ({ ...route, enabled: true, reads: "public", allowEncoded: true }) as const);

const KIT_QA_AUTH_ROUTE = {
  method: "POST",
  path: "/auth/qa/:identity",
  enabled: true,
  reads: "public",
  dynamic: {
    id: "/auth/qa/[identity]",
    matches: (_raw: string, decoded: string) => /^\/auth\/qa\/[^/]+$/.test(decoded),
  },
} as const;

export const KIT_AUTH_ROUTES = [...sessionRoutes, KIT_QA_AUTH_ROUTE];

export function authOriginRefusal(request: Request, requestId: string) {
  return opsCrossOriginResponse(request, requestId);
}
