import { EVENT_TRANSITIONS } from "./routes-writes";

function dynamicWrite(method: string, path: string, id: string, pattern: RegExp) {
  return {
    method,
    path,
    enabled: true,
    reads: "public",
    dynamic: {
      id,
      matches: (raw: string, decoded: string) => pattern.test(raw) && pattern.test(decoded),
    },
  } as const;
}

export const KIT_RSVP_ROUTES = [
  dynamicWrite("*", "/events/:key/rsvp", "/events/[key]/rsvp", /^\/events\/[^/]+\/rsvp$/),
  dynamicWrite("POST", "/e/:key/rsvp", "/e/[key]/rsvp", /^\/e\/[^/]+\/rsvp$/),
] as const;

export const KIT_MODERATOR_EVENT_ROUTES = [
  { method: "POST", path: "/events", enabled: true, reads: "public" },
  dynamicWrite("PATCH", "/events/:key", "/events/[key]", /^\/events\/[^/]+$/),
  ...[...EVENT_TRANSITIONS, "duplicate"].map((action) =>
    dynamicWrite(
      "POST",
      `/events/:key/${action}`,
      "/events/[key]/[action]",
      new RegExp(`^/events/[^/]+/${action}$`),
    ),
  ),
] as const;

export const KIT_EVENT_WRITE_ROUTES = [...KIT_RSVP_ROUTES, ...KIT_MODERATOR_EVENT_ROUTES] as const;
