export const MOUNT_ATTR = "data-island";

export const ISLANDS = [
  "events-calendar",
  "past-events",
  "going-count",
  "rsvp-button",
  "member-profile",
  "attendees-live",
] as const;

export type IslandName = (typeof ISLANDS)[number];

export const POLLING: Record<IslandName, { pollMs: number | null; reason: string }> = {
  "events-calendar": {
    pollMs: null,
    reason:
      "User-driven fetches only (month step, settled search, past drawer, retry); " +
      "at most one request in flight, abort the previous. Events change slowly; Discord is the live channel.",
  },
  "past-events": {
    pollMs: null,
    reason: "Append-only archive; page-turn fetches only, no read loop.",
  },
  "going-count": {
    pollMs: null,
    reason:
      "Event-driven refresh on the going-count-updated CustomEvent; one GET /events.json " +
      "per answered event, or none when the event carries the row; non-matching keys fire " +
      "no request.",
  },
  "rsvp-button": {
    pollMs: null,
    reason: "Writes only against the singular RSVP resource; optimistic states, no read loop.",
  },
  "member-profile": {
    pollMs: null,
    reason: "Edit/save/cancel PATCH flow; no read loop.",
  },
  "attendees-live": {
    pollMs: null,
    reason:
      "Event-driven fragment refresh on the going-count-updated CustomEvent; one non-rotating " +
      "GET /e/:key (x-two-island fragment header) per answered event with a single bounded " +
      "retry, non-matching keys fire no request.",
  },
};

export const DISCOVERY_HTML_MAX_BYTES = 1_048_576;
