import type { Env } from "../env";
import { KIT_EVENT_JSON_ROUTE } from "./kit-json-routes";
import { fetchEventRead } from "./read-request";
import { readEventSession } from "./read-session";
import { eventDetailJson } from "./routes-json";

/**
 * Candidate for an already matched event-detail JSON request. The dispatcher
 * owns route selection, decoded keys, ordered ingress, logging and global
 * headers. The shared handler owns the single events-read admission charge.
 */
export async function fetchKitEventDetailJson(
  request: Request,
  env: Env,
  key: string,
  requestId?: string,
): Promise<Response | null> {
  if (request.method !== "GET" && request.method !== "HEAD") return null;

  return fetchEventRead(request, env, KIT_EVENT_JSON_ROUTE.path, requestId, (input) =>
    eventDetailJson(
      input,
      () => key,
      () => readEventSession(request, env, input.res.headers, false),
    ),
  );
}
