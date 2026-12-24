import { renderDate } from "../render-clock";
import { dbFor } from "../admin/db";
import { savedEventReview } from "../admin/event-saved-review";
import { renderNotFoundDocument } from "../error-responses";
import { databaseUnavailable, databaseUnavailableBuffered, forbidden } from "../errors";
import { bufferedMemberHtml, bufferedMemberText, memberReadBoundary } from "../member-reads";
import { MAX_RETURN_DESTINATION_BYTES } from "../join/service";
import { readJoinResult, takeJoinResult } from "../return-journey";
import { eventJsonLd, siteJsonLd } from "../seo-json-ld";
import { canonicalEventKey, eventKeyAllowed } from "./keys";
import { cachedNotFoundSuggestions } from "../not-found-suggestions";
import {
  ATTENDEE_PAGE_SIZE,
  getEventForModeratorReview,
  getEventNeighbors,
  getEventSeriesContext,
  getPublicEvent,
  getViewerRsvp,
  listGoingAttendees,
  listRelatedEvents,
  nextAttendeePage,
  parseAttendeePageParam,
  type EventLink,
  type EventNeighbors,
  type EventSeriesContext,
  type PublicEvent,
} from "./reads";
import { archiveContext } from "./archive-context";
import { archiveEventHref } from "./attendee-paths";
import { authReturnHref } from "./auth-return.server";
import { facebookEventSource } from "./campaign-links";
import { waitlistPosition } from "./waitlist";
import { recordAccess } from "../admin/store";
import { EventGonePage, EventPage } from "./pages";
import { eventDetailJson } from "./routes-json";
import { honoReadWire } from "./read-request";
import { publicReadGuard, type App, type SessionReader } from "./routes-shared";

function jsonLd(e: PublicEvent, appUrl: string): string {
  return eventJsonLd(e, appUrl);
}

function siteIdentities(appUrl: string): string {
  return siteJsonLd(appUrl);
}

export function registerDetailRoutes(
  app: App,
  readSession: SessionReader,
  readFragmentSession: SessionReader,
): void {
  app.get("/events/:key", (c) =>
    eventDetailJson(
      honoReadWire(c),
      () => c.req.param("key"),
      () => readFragmentSession(c),
    ),
  );

  app.get("/e/:key", async (c) => {
    const now =
      typeof __TWO_LOCAL_CAPTURE__ !== "undefined" && __TWO_LOCAL_CAPTURE__ === true
        ? renderDate(c.req.raw, c.env)
        : undefined;
    const limited = await publicReadGuard(c);
    if (limited) return limited;
    let viewer: string | null = null;
    c.header("vary", "Cookie");
    await memberReadBoundary(
      c,
      () => ({ viewer, resource: "member", action: "list", route: "events.page" }),
      async (entry) => {
        const db = await dbFor(c);
        if (!db) throw new Error("Event audit database unavailable");
        return recordAccess(db, entry);
      },
      async () => {
        const notFound = () => bufferedMemberHtml(c, "", 404);
        const render = async () => {
          const key = c.req.param("key") ?? "";
          const canonical = canonicalEventKey(key);
          if (canonical && canonical !== key) {
            c.header("location", `/e/${encodeURIComponent(canonical)}${new URL(c.req.url).search}`);
            return bufferedMemberText(c, "", 301);
          }
          if (!eventKeyAllowed(key, c.env.APP_URL)) return notFound();
          const db = await dbFor(c);
          if (!db) return databaseUnavailableBuffered(c);
          const wantsReview = c.req.query("review") === "1";
          const reviewSession = wantsReview ? await readSession(c) : null;
          if (wantsReview && !reviewSession?.moderator) return forbidden(c);
          if (wantsReview) c.header("cache-control", "private, no-store");
          const e = wantsReview
            ? await getEventForModeratorReview(db, key)
            : await getPublicEvent(db, key);
          if (!e) return notFound();
          if (e.status === "cancelled" && !wantsReview) {
            c.header("x-robots-tag", "noindex, nofollow");
            c.header("cache-control", "private, no-store");
            let related: EventLink[] = [];
            try {
              related = await listRelatedEvents(db, e, now);
            } catch {
              related = [];
            }
            return bufferedMemberHtml(
              c,
              <EventGonePage
                e={e}
                related={related}
                jsonLd={jsonLd(e, c.env.APP_URL)}
                siteJsonLd={siteIdentities(c.env.APP_URL)}
              />,
              410,
            );
          }
          const session =
            reviewSession ??
            (c.req.header("x-two-island") === "attendees-live"
              ? await readFragmentSession(c)
              : await readSession(c));
          viewer = session?.id ?? null;
          if (e.status === "draft" && !session?.moderator) return forbidden(c);
          if (wantsReview || e.status === "draft" || e.status === "past")
            c.header("x-robots-tag", "noindex, nofollow");
          const joinResult = await readJoinResult(c);
          const member = session?.member === true;
          const attendeePage = parseAttendeePageParam(c.req.query("attendees"));
          const archive = archiveContext(new URL(c.req.url).search);
          const neighborsSettled = getEventNeighbors(db, e, now).then(
            (neighbors) => neighbors,
            (): EventNeighbors => ({ previous: null, next: null }),
          );
          const relatedSettled = listRelatedEvents(db, e, now).then(
            (related) => related,
            (): EventLink[] => [],
          );
          const seriesSettled = getEventSeriesContext(db, e).then(
            (series) => series,
            (): EventSeriesContext | null => null,
          );
          const [neighbors, related, series, attendees, position, answer] = await Promise.all([
            neighborsSettled,
            relatedSettled,
            seriesSettled,
            session?.member ? listGoingAttendees(db, e.id, attendeePage) : Promise.resolve([]),
            session ? waitlistPosition(db, e.id, session.id) : Promise.resolve(null),
            session && member ? getViewerRsvp(db, e.id, session.id) : Promise.resolve(null),
          ]);
          const attendeeLookahead =
            session?.member && attendees.length === ATTENDEE_PAGE_SIZE
              ? await listGoingAttendees(db, e.id, nextAttendeePage(attendeePage), 1)
              : [];
          const attendeesPaging = {
            page: attendeePage,
            prevHref:
              attendeePage > 1
                ? archiveEventHref(
                    e.eventKey,
                    archive,
                    attendees.length === 0 ? 1 : attendeePage - 1,
                    wantsReview,
                  )
                : null,
            nextHref:
              attendeeLookahead.length > 0
                ? archiveEventHref(e.eventKey, archive, attendeePage + 1, wantsReview)
                : null,
          };
          const returnTo = authReturnHref(
            e.eventKey,
            archive,
            attendeePage,
            MAX_RETURN_DESTINATION_BYTES,
          );
          return bufferedMemberHtml(
            c,
            <EventPage
              now={now}
              e={e}
              review={
                wantsReview ? savedEventReview(e, new Date(), new URL(c.req.url).search) : undefined
              }
              publishedNotice={
                session?.moderator &&
                e.status === "published" &&
                c.req.query("published") === "1" &&
                !wantsReview
              }
              neighbors={neighbors}
              related={related}
              series={series}
              attendees={attendees}
              attendeesPaging={attendeesPaging}
              archive={archive}
              appUrl={c.env.APP_URL}
              jsonLd={jsonLd(e, c.env.APP_URL)}
              siteJsonLd={siteIdentities(c.env.APP_URL)}
              session={session}
              joinResult={joinResult}
              waitlistPosition={position}
              member={member}
              answer={answer}
              returnTo={returnTo}
              joinSource={facebookEventSource(new URL(c.req.url).searchParams)}
              attendeePage={attendeePage}
              markdownAlternate={e.status === "draft" ? undefined : `/e/${e.eventKey}.md`}
            />,
          );
        };
        await render();
      },
      databaseUnavailable,
    );
    if (c.res.status === 404) {
      c.header("x-robots-tag", "noindex, nofollow");
      c.res = await c.html(
        renderNotFoundDocument(await cachedNotFoundSuggestions(c.env, c.req.path)),
        404,
      );
    }
    if (c.res.status === 200) await takeJoinResult(c);
    return c.res;
  });
}
