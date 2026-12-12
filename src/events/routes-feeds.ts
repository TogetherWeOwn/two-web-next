import { dbFor } from "../admin/db";
import { isDatabaseUnavailable } from "../db/errors";
import type { Session } from "../env";
import { honoReadWire, type EventReadWire } from "./read-request";
import { OUTAGE_RETRY_AFTER_SECONDS } from "../error-responses";
import { etagFor, matchesIfNoneMatch } from "../http/conditional";
import {
  IcsSequenceRangeError,
  IcsTimestampRangeError,
  eventIcs,
  eventsIcsCollection,
  eventsRss,
  isWireInstant,
  latestWireUpdatedAt,
  parseFeedGameScope,
} from "./feeds";
import { canonicalEventKey, eventKeyAllowed } from "./keys";
import { EVENT_CALENDAR_ROUTE } from "./kit-event-calendar-route";
import { getEventRow, listFeed } from "./reads";
import { unavailableFeed, type App, type SessionReader } from "./routes-shared";

/** Strong validator over the bytes; preserve queued headers, but never read or issue a session here. */
async function feedResponse(
  c: EventReadWire,
  body: string,
  headers: Record<string, string>,
): Promise<Response> {
  const etag = await etagFor(body, "SHA-256");
  if (matchesIfNoneMatch(c.req.header("if-none-match"), etag)) {
    return c.body(null, 304, { etag, "cache-control": headers["cache-control"]! });
  }
  return c.body(body, 200, { ...headers, etag });
}

async function calendarFeedResponse(
  c: EventReadWire,
  build: () => string,
  headers: Record<string, string>,
): Promise<Response> {
  try {
    return feedResponse(c, build(), headers);
  } catch (error) {
    if (error instanceof IcsTimestampRangeError) {
      return unavailableFeed(c, "Calendar timestamp unavailable");
    }
    if (!(error instanceof IcsSequenceRangeError)) throw error;
    return unavailableFeed(c, "Calendar revision unavailable");
  }
}

export const feedHandlers = {
  async rss(c: EventReadWire): Promise<Response> {
    const limited = await c.admit();
    if (limited) return limited;
    const db = await dbFor(c);
    if (!db)
      return unavailableFeed(c, "Events temporarily unavailable", OUTAGE_RETRY_AFTER_SECONDS);
    const rows = await listFeed(db, ["published", "cancelled"]);
    const skippedUpdatedAt = rows.filter((r) => !isWireInstant(r.updatedAt)).length;
    if (skippedUpdatedAt > 0) {
      console.warn("eventsRss excluded non-wire updatedAt from lastBuildDate.", {
        skipped: skippedUpdatedAt,
      });
    }
    const built = latestWireUpdatedAt(rows);
    return feedResponse(c, eventsRss(rows, c.env.APP_URL, built), {
      "content-type": "application/rss+xml; charset=utf-8",
      "cache-control": "max-age=300, public",
    });
  },

  async calendar(c: EventReadWire): Promise<Response> {
    const limited = await c.admit();
    if (limited) return limited;
    const scope = parseFeedGameScope(c.req.query("game"));
    if (scope === undefined) {
      return c.text("Invalid game filter.", 400, { "cache-control": "no-store" });
    }
    const db = await dbFor(c);
    if (!db)
      return unavailableFeed(c, "Events temporarily unavailable", OUTAGE_RETRY_AFTER_SECONDS);
    const rows = await listFeed(db, ["published", "cancelled"], new Date(), scope);
    return feedResponse(c, eventsIcsCollection(rows, c.env.APP_URL, scope), {
      "content-type": "text/calendar; charset=utf-8",
      "content-disposition": 'inline; filename="events.ics"',
      "cache-control": "max-age=300, public",
    });
  },

  async eventCalendar(
    c: EventReadWire,
    readKey: () => string,
    readSession: () => Promise<Session | null>,
  ): Promise<Response> {
    const limited = await c.admit();
    if (limited) return limited;
    const key = readKey();
    const canonical = canonicalEventKey(key);
    if (canonical && canonical !== key) {
      const search = new URL(c.req.url).search;
      return c.redirect(`/events/${encodeURIComponent(canonical)}.ics${search}`, 301);
    }
    if (!eventKeyAllowed(key, c.env.APP_URL)) {
      c.header("x-robots-tag", "noindex, nofollow");
      return c.notFound();
    }
    const db = await dbFor(c);
    if (!db)
      return unavailableFeed(c, "Events temporarily unavailable", OUTAGE_RETRY_AFTER_SECONDS);
    const e = await getEventRow(db, key);
    if (!e) {
      c.header("x-robots-tag", "noindex, nofollow");
      return c.notFound();
    }
    if (e.status === "draft") {
      let session;
      try {
        session = await readSession();
      } catch (err) {
        if (err instanceof Error && err.name !== "Error" && !isDatabaseUnavailable(err)) throw err;
        console.error("draft ICS could not resolve the session; refusing.", {
          exception: err instanceof Error ? err.constructor.name : "unknown",
        });
        return c.databaseUnavailable();
      }
      if (!session?.moderator) return c.text("Forbidden", 403);
    }
    return calendarFeedResponse(c, () => eventIcs(e, c.env.APP_URL), {
      "content-type": "text/calendar; charset=utf-8",
      "content-disposition": `attachment; filename="${e.eventKey}.ics"`,
      "cache-control": "max-age=300, private",
    });
  },
};

export function registerFeedRoutes(app: App, readSession: SessionReader): void {
  app.get("/events.rss", (c) => feedHandlers.rss(honoReadWire(c)));
  app.get("/events.ics", (c) => feedHandlers.calendar(honoReadWire(c)));
  app.get(EVENT_CALENDAR_ROUTE, (c) =>
    feedHandlers.eventCalendar(
      honoReadWire(c),
      () => c.req.param("file").slice(0, -4),
      () => readSession(c),
    ),
  );
}
