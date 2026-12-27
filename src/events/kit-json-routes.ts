import { isSingleEventCalendarPath } from "./kit-event-calendar-route";

export const KIT_EVENT_COLLECTION_ROUTE = {
  method: "GET",
  path: "/events.json",
  enabled: true,
  reads: "public",
} as const;

export const KIT_EVENT_JSON_ROUTE = {
  method: "GET",
  path: "/events/:key",
  enabled: true,
  reads: "public",
  dynamic: {
    id: "/events/[key]",
    encoding: "decoded",
    matches: (decoded: string) =>
      /^\/events\/[^/]+$/.test(decoded) && !isSingleEventCalendarPath(decoded),
  },
} as const;
