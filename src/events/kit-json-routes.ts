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
    // Match singleCalendarPath's line-break exclusion so malformed .ics keys keep the detail JSON refusal.
    matches: (decoded: string) => /^\/events\/(?![^/\r\n\u2028\u2029]+\.ics$)[^/]+$/.test(decoded),
  },
} as const;
