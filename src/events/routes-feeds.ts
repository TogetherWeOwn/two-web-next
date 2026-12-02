// Shared calendar and RSS handlers plus their existing Hono registrations.
import { dbFor } from "../admin/db";
import { isDatabaseUnavailable } from "../db/errors";
import type { Session } from "../env";
import { renderNotFoundDocument } from "../error-pages";
import { endpointDatabaseUnavailable, OUTAGE_RETRY_AFTER_SECONDS } from "../error-responses";
import { BRANDED_NOT_FOUND } from "../http/not-found";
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
import { eventReadQuery, eventReadRedirect, honoEventRead, type EventRead } from "./read-request";
import { unavailableFeed, type App, type SessionReader } from "./routes-shared";

function unavailable(input: EventRead): Response {
  return unavailableFeed(
    input.request,
    input.requestId,
    input.headers,
    "Events temporarily unavailable",
    OUTAGE_RETRY_AFTER_SECONDS,
  );
}

async function missingCalendar(headers: Headers): Promise<Response> {
  // The matched .ics suffix is asset-like, including its legacy encoded aliases.
  // The branded shell on those paths has no event suggestions.
  for (const [name, value] of Object.entries(BRANDED_NOT_FOUND.headers)) headers.set(name, value);
  headers.set("x-robots-tag", "noindex, nofollow");
  return new Response(await renderNotFoundDocument(), {
    status: BRANDED_NOT_FOUND.status,
    headers,
  });
}

/** Strong validator over the bytes; preserve queued headers, but never read or issue a session here. */
async function feedResponse(
  { request, headers }: EventRead,
  body: string,
  wire: { "cache-control": string; "content-type": string; "content-disposition"?: string },
): Promise<Response> {
  const etag = await etagFor(body, "SHA-256");
  headers.set("etag", etag);
  headers.set("cache-control", wire["cache-control"]);
  if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers });
  }
  headers.set("content-type", wire["content-type"]);
  const disposition = wire["content-disposition"];
  if (disposition) headers.set("content-disposition", disposition);
  return new Response(body, { headers });
}

async function calendarFeedResponse(
  input: EventRead,
  build: () => string,
  disposition: string,
): Promise<Response> {
  try {
    return feedResponse(input, build(), {
      "cache-control": "max-age=300, private",
      "content-type": "text/calendar; charset=utf-8",
      "content-disposition": disposition,
    });
  } catch (error) {
    if (error instanceof IcsTimestampRangeError) {
      return unavailableFeed(
        input.request,
        input.requestId,
        input.headers,
        "Calendar timestamp unavailable",
      );
    }
    if (!(error instanceof IcsSequenceRangeError)) throw error;
    return unavailableFeed(
      input.request,
      input.requestId,
      input.headers,
      "Calendar revision unavailable",
    );
  }
}

export const feedHandlers = {
  async rss(input: EventRead): Promise<Response> {
    const { env, admit } = input;
    const limited = await admit();
    if (limited) return limited;
    const db = await dbFor({ env });
    if (!db) return unavailable(input);
    // Same status scope as the ICS collection: cancelled rows ship marked
    // (`Cancelled: ` title prefix plus the one-line description note), so RSS
    // subscribers never keep a stale "it's on" entry.
    const rows = await listFeed(db, ["published", "cancelled"]);
    const skippedUpdatedAt = rows.filter((r) => !isWireInstant(r.updatedAt)).length;
    if (skippedUpdatedAt > 0) {
      console.warn("eventsRss excluded non-wire updatedAt from lastBuildDate.", {
        skipped: skippedUpdatedAt,
      });
    }
    const built = latestWireUpdatedAt(rows);
    return feedResponse(input, eventsRss(rows, env.APP_URL, built), {
      "cache-control": "max-age=300, public",
      "content-type": "application/rss+xml; charset=utf-8",
    });
  },

  async calendar(input: EventRead): Promise<Response> {
    const { request, env, headers, admit } = input;
    const limited = await admit();
    if (limited) return limited;
    // Scope validation precedes any read and any conditional success: a
    // malformed scope refuses instead of 304ing, with no reflected input.
    const scope = parseFeedGameScope(eventReadQuery(new URL(request.url), "game"));
    if (scope === undefined) {
      headers.set("cache-control", "no-store");
      headers.set("content-type", "text/plain; charset=UTF-8");
      return new Response("Invalid game filter.", { status: 400, headers });
    }
    const db = await dbFor({ env });
    if (!db) return unavailable(input);
    const rows = await listFeed(db, ["published", "cancelled"], new Date(), scope);
    return feedResponse(input, eventsIcsCollection(rows, env.APP_URL, scope), {
      "cache-control": "max-age=300, public",
      "content-type": "text/calendar; charset=utf-8",
      "content-disposition": 'inline; filename="events.ics"',
    });
  },

  // Same view policy as /e/:key: drafts are moderator-only; cancelled/past download fine.
  // Missing keys use the branded 404 (suggestions + noindex), never bare plaintext.
  async eventCalendar(
    input: EventRead,
    readKey: () => string,
    readSession: () => Promise<Session | null>,
  ): Promise<Response> {
    const { request, env, requestId, headers, admit } = input;
    const limited = await admit();
    if (limited) return limited;
    const key = readKey();
    // One canonical key form per event, mirroring /e/:key: a valid key in
    // another letter case 301s to the canonical URL before any read.
    // Seed/demo keys and unparsable keys keep their current path (forged
    // keys still refuse, unknown keys still 404).
    const canonical = canonicalEventKey(key);
    if (canonical && canonical !== key) {
      const search = new URL(request.url).search;
      return eventReadRedirect(
        headers,
        `/events/${encodeURIComponent(canonical)}.ics${search}`,
        301,
      );
    }
    if (!eventKeyAllowed(key, env.APP_URL)) return missingCalendar(headers);
    const db = await dbFor({ env });
    if (!db) return unavailable(input);
    const e = await getEventRow(db, key);
    if (!e) return missingCalendar(headers);
    if (e.status === "draft") {
      let session;
      try {
        session = await readSession();
      } catch (err) {
        // Rotation errors arrive already normalized (classified outage or
        // plain Error) and answer 503, never a silent guest; rotate resolving
        // false (row ineligible) already returned null and stays the 403
        // guest refusal below. Named non-outage exceptions are genuine
        // programming errors, not outages, so they rethrow to 500 like home.
        // Class-only log: driver messages can carry DSN fragments.
        if (err instanceof Error && err.name !== "Error" && !isDatabaseUnavailable(err)) throw err;
        console.error("draft ICS could not resolve the session; refusing.", {
          exception: err instanceof Error ? err.constructor.name : "unknown",
        });
        return endpointDatabaseUnavailable(request, env.DISCORD_INVITE_URL, requestId, headers);
      }
      if (!session?.moderator) {
        headers.set("content-type", "text/plain; charset=UTF-8");
        return new Response("Forbidden", { status: 403, headers });
      }
    }
    // A single-event download has no other rows to protect: a
    // sequence- or timestamp-poison row answers the honest 503 with no-store
    // (no ETag, no attachment) instead of an event-less 200 calendar.
    return calendarFeedResponse(
      input,
      () => eventIcs(e, env.APP_URL),
      `attachment; filename="${e.eventKey}.ics"`,
    );
  },
};

export function registerFeedRoutes(app: App, readSession: SessionReader): void {
  app.get("/events.rss", (c) => honoEventRead(c, feedHandlers.rss));
  app.get("/events.ics", (c) => honoEventRead(c, feedHandlers.calendar));
  app.get(EVENT_CALENDAR_ROUTE, (c) =>
    honoEventRead(c, (input) =>
      feedHandlers.eventCalendar(
        input,
        () => c.req.param("file").slice(0, -4),
        () => readSession(c),
      ),
    ),
  );
}
