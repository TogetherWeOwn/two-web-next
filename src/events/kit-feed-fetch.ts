import type { Env } from "../env";
import { EVENT_CALENDAR_ROUTE } from "./kit-event-calendar-route";
import { KIT_STATIC_FEED_PATHS } from "./kit-static-feed-routes";
import { fetchEventRead } from "./read-request";
import { readEventSession } from "./read-session";
import { feedHandlers } from "./routes-feeds";

export type FeedRead =
  | { kind: "rss" }
  | { kind: "calendar" }
  | { kind: "event-calendar"; key: string };

export async function fetchKitFeed(
  request: Request,
  env: Env,
  feed: FeedRead,
  requestId?: string,
): Promise<Response | null> {
  if (request.method !== "GET" && request.method !== "HEAD") return null;

  const route =
    feed.kind === "event-calendar" ? EVENT_CALENDAR_ROUTE : KIT_STATIC_FEED_PATHS[feed.kind];
  return fetchEventRead(
    request,
    env,
    route,
    requestId,
    (input) =>
      feed.kind === "event-calendar"
        ? feedHandlers.eventCalendar(
            input,
            () => feed.key,
            () => readEventSession(request, env, input.res.headers, true),
          )
        : feedHandlers[feed.kind](input),
    "feed",
  );
}
