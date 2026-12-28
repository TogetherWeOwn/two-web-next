import { EVENT_TRANSITIONS } from "./routes-writes";

function dynamicWrite(method: string, path: string, id: string, pattern: RegExp) {
  return {
    method,
    path,
    enabled: true,
    reads: "public",
    dynamic: {
      id,
      encoding: "decoded",
      matches: (decoded: string) => pattern.test(decoded),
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

// Match the original request's decoded path before classifying near misses.
// Only an exact registration can consume a body or use a session.
export function eventWriteTarget(method: string, path: string) {
  const rsvp = KIT_RSVP_ROUTES.find(({ dynamic }) => dynamic.matches(path));
  if (rsvp || /^\/+(?:e|events)\/[^/]+\/rsvp(?:\/(?:__data\.json)?)?$/i.test(path)) {
    return {
      kind: "rsvp",
      route: rsvp?.method === "*" || rsvp?.method === method ? rsvp : undefined,
    } as const;
  }

  const event = KIT_MODERATOR_EVENT_ROUTES.find((route) =>
    "dynamic" in route ? route.dynamic.matches(path) : route.path === path,
  );
  // GET and HEAD on the collection and individual events belong to the
  // page, JSON and calendar readers, even when those readers roll back.
  if (method === "GET" || method === "HEAD") {
    if (!event || !("dynamic" in event) || event.method !== "POST") return;
  } else if (!event && !/^\/events\/(?:[^/]+(?:\/[^/]+)?\/?)?$/.test(path)) {
    return;
  }
  return { kind: "event", route: event?.method === method ? event : undefined } as const;
}
