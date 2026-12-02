import type { RequestHandler } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import { fetchEventRead, type EventReadWire } from "../../../../src/events/read-request";
import { PUBLIC_API_PATHS } from "../../../../src/public-data/kit-routes";
import { publicApiHandlers } from "../../../../src/public-data/routes";

export const trailingSlash = "ignore";

export function jsonRead(
  route: string,
  respond: (input: EventReadWire, key: string) => Promise<Response>,
): RequestHandler {
  return ({ request, params, locals }) =>
    fetchEventRead(request, env, route, locals.requestId, (input) =>
      respond(input, params.key ?? ""),
    );
}

export const publicEvents = jsonRead(PUBLIC_API_PATHS.events, publicApiHandlers.events);
export const publicEvent = jsonRead(PUBLIC_API_PATHS.event, (input, key) =>
  publicApiHandlers.event(input, () => key),
);
export const publicCommunity = jsonRead(PUBLIC_API_PATHS.community, publicApiHandlers.community);
export const publicJoin = jsonRead(PUBLIC_API_PATHS.join, publicApiHandlers.join);
export const openApi = jsonRead(PUBLIC_API_PATHS.openApi, publicApiHandlers.openApi);
