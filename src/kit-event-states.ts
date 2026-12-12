import { alertRequestError, exceptionClass } from "./alerts";
import type { Db } from "./db/index";
import type { Env } from "./env";
import {
  calendarDayLongLabel,
  effectiveZone,
  formatEventWhen,
  instantIso,
  wallDateIso,
  wallTimeHm,
} from "./events/date-format";
import { kitEventFacts, type KitEventFact } from "./events/kit-event-facts";
import { canonicalEventKey, eventKeyAllowed } from "./events/keys";
import { fmt } from "./events/pages-shared";
import { safeRequestId } from "./request-log";
import type { EventLink, PublicEvent } from "./events/reads";
import type { SuggestedEvent } from "./events/suggestions";
import { eventJsonLd, siteJsonLd } from "./seo-json-ld";

export interface EventStateStore {
  dbForFn: (ctx: { env: Env }) => Promise<Db | null>;
  getEventFn: (db: Db, key: string) => Promise<PublicEvent | null>;
  relatedFn: (db: Db, event: Pick<PublicEvent, "id" | "game">) => Promise<EventLink[]>;
  suggestionsFn: (env: Env, path: string) => Promise<SuggestedEvent[]>;
}

export interface EventStateRequest {
  key: string;
  search: string;
  path: string;
  env: Env;
  /** Called exactly once per resolution: SvelteKit throws on a double-set. */
  setHeaders: (headers: Record<string, string>) => void;
  store: EventStateStore;
  requestId?: string;
}

export interface EventGoneAlternative {
  key: string;
  title: string;
  whenText: string;
  datetime: string;
  location: string | null;
}

export interface EventGoneModel {
  title: string;
  game: string | null;
  eventKey: string;
  existingResponses: number;
  icsUrl: string;
  markdownAlternate: string;
  upcomingUrl: string;
  scheduled: { datetime: string; clock: string; day: string; anchor: string } | null;
  facts: KitEventFact[];
  nextDate: { href: string; datetime: string; whenText: string } | null;
  related: EventGoneAlternative[];
  jsonLd: string;
  siteJsonLd: string;
}

export interface EventMissingSuggestion {
  key: string;
  title: string;
  whenText: string;
  datetime: string;
  location: string | null;
}

export interface EventMissingModel {
  suggestions: EventMissingSuggestion[];
}

export type EventStateOutcome =
  | { kind: "redirect"; location: string }
  | { kind: "gone"; model: EventGoneModel; status: 410; headers: Record<string, string> }
  | { kind: "missing"; model: EventMissingModel; status: 404; headers: Record<string, string> }
  | { kind: "forbidden"; status: 403; headers: Record<string, string> }
  | { kind: "unavailable"; status: 503; headers: Record<string, string> }
  | { kind: "live" };

const NOINDEX = "noindex, nofollow";
const NO_STORE: Record<string, string> = { "cache-control": "private, no-store" };

export function eventGoneModel(
  event: PublicEvent,
  related: EventLink[],
  appUrl: string,
  upcoming?: EventLink | null,
): EventGoneModel {
  const datetime = instantIso(event.startsAt);
  const zone = effectiveZone(event.timezone);
  return {
    title: event.title,
    game: event.game,
    eventKey: event.eventKey,
    existingResponses: event.goingCount,
    icsUrl: `/events/${event.eventKey}.ics`,
    markdownAlternate: `/e/${event.eventKey}.md`,
    upcomingUrl: "/events",
    scheduled: datetime
      ? {
          datetime,
          clock: wallTimeHm(event.startsAt, zone),
          day: calendarDayLongLabel(wallDateIso(event.startsAt, zone)),
          anchor: `${zone} · ${wallTimeHm(event.startsAt, "UTC")} UTC`,
        }
      : null,
    facts: kitEventFacts({ organizerName: event.organizer_name ?? null, game: event.game }),
    nextDate: upcoming
      ? {
          href: `/e/${upcoming.eventKey}`,
          datetime: upcoming.startsAt.toISOString(),
          whenText: formatEventWhen(upcoming.startsAt, upcoming.timezone),
        }
      : null,
    related: related.map((link) => ({
      key: link.eventKey,
      title: link.title,
      whenText: fmt(link.startsAt, link.timezone),
      datetime: link.startsAt.toISOString(),
      location: link.location,
    })),
    jsonLd: eventJsonLd(event, appUrl),
    siteJsonLd: siteJsonLd(appUrl),
  };
}

function missingSuggestion(s: SuggestedEvent): EventMissingSuggestion {
  return {
    key: s.key,
    title: s.title,
    whenText: `${s.startsAt.toISOString().slice(0, 16).replace("T", " ")} UTC`,
    datetime: s.startsAt.toISOString(),
    location: s.location,
  };
}

export async function resolveEventState(req: EventStateRequest): Promise<EventStateOutcome> {
  const { key, search, path, env, setHeaders, store, requestId } = req;
  const appUrl = env.APP_URL;

  const canonical = canonicalEventKey(key);
  if (canonical && canonical !== key) {
    setHeaders({});
    return { kind: "redirect", location: `/e/${encodeURIComponent(canonical)}${search}` };
  }

  let missing: EventMissingModel | null = null;
  if (eventKeyAllowed(key, appUrl)) {
    let db: Db | null;
    try {
      db = await store.dbForFn({ env });
    } catch (err) {
      if (typeof (err as { status?: unknown })?.status !== "number") {
        alertRequestError(err, { method: "GET", route: "/e/:key", requestId });
      }
      const headers = { ...NO_STORE };
      setHeaders(headers);
      return { kind: "unavailable", status: 503, headers };
    }
    if (!db) {
      const headers = { ...NO_STORE };
      setHeaders(headers);
      return { kind: "unavailable", status: 503, headers };
    }
    let event: PublicEvent | null;
    try {
      event = await store.getEventFn(db, key);
    } catch (err) {
      if (typeof (err as { status?: unknown })?.status !== "number") {
        alertRequestError(err, { method: "GET", route: "/e/:key", requestId });
      }
      const headers = { ...NO_STORE };
      setHeaders(headers);
      return { kind: "unavailable", status: 503, headers };
    }
    if (event) {
      if (event.status === "cancelled") {
        let related: EventLink[] = [];
        try {
          related = await store.relatedFn(db, event);
        } catch (err) {
          console.warn("Event alternatives unavailable; serving the empty list.", {
            request_id: safeRequestId(requestId),
            exception: exceptionClass(err),
          });
          related = [];
        }
        const headers = { ...NO_STORE, "x-robots-tag": NOINDEX };
        setHeaders(headers);
        return {
          kind: "gone",
          status: 410,
          headers,
          model: eventGoneModel(event, related, appUrl),
        };
      }
      if (event.status === "draft") {
        const headers: Record<string, string> = { ...NO_STORE };
        setHeaders(headers);
        return { kind: "forbidden", status: 403, headers };
      }
      setHeaders({});
      return { kind: "live" };
    }
  }
  let suggestions: SuggestedEvent[] = [];
  try {
    suggestions = await store.suggestionsFn(env, path);
  } catch {
    suggestions = [];
  }
  missing = { suggestions: suggestions.map(missingSuggestion) };
  const headers = { ...NO_STORE, "x-robots-tag": NOINDEX };
  setHeaders(headers);
  return { kind: "missing", status: 404, headers, model: missing };
}
