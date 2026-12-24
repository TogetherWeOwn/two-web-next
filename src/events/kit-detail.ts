import { timeStaleAt } from "../../lib/time-freshness-clock";
import { dbFor } from "../admin/db";
import { savedEventReview } from "../admin/event-saved-review";
import {
  renderEventPublishedNoticeHtml,
  renderSavedEventReviewHtml,
} from "../admin/pages/event-form-review";
import { alertRequestError, exceptionClass } from "../alerts";
import type { Db } from "../db/index";
import type { Env } from "../env";
import { RSVP_COPY, type RsvpClosedReason } from "../islands/contracts";
import type { KitRequestSession } from "../kit-session";
import { eventGoneModel } from "../kit-event-states";
import type {
  EventGoneModel,
  EventMissingModel,
  EventMissingSuggestion,
} from "../kit-event-states";
import { MAX_RETURN_DESTINATION_BYTES } from "../join/service";
import { kitPublicReadGuard } from "../kit-past-events";
import { declareMemberResult } from "../member-reads";
import { cachedNotFoundSuggestions } from "../not-found-suggestions";
import { safeRequestId } from "../request-log";
import type { JoinResult } from "../return-journey";
import { canonicalUrl } from "../seo";
import { eventJsonLd, siteJsonLd } from "../seo-json-ld";
import { withEventDetailHtml, type EventDetailHtml } from "./detail-leaves";
import {
  cardTimeLabel,
  effectiveZone,
  formatDetailWhen,
  formatElapsedDuration,
  instantIso,
  isValidZone,
} from "./date-format";
import { directionsUrl, googleCalendarUrl, isWireInstant } from "./feeds";
import { canonicalEventKey, eventKeyAllowed } from "./keys";
import { eventLinkAvailability } from "./link-availability";
import { isOngoing } from "./ongoing";
import {
  ATTENDEE_PAGE_SIZE,
  getEventForModeratorReview,
  getEventNeighbors,
  getEventSeriesContext,
  getPublicEvent,
  getPublicEventRow,
  getViewerRsvp,
  isRenderableEventWindow,
  listGoingAttendees,
  listRelatedEvents,
  parseAttendeePageParam,
  withGoingCount,
  type EventAttendee,
  type EventLink,
  type EventNeighbors,
  type EventSeriesContext,
  type PublicEvent,
  type PublicEventRow,
  type ViewerRsvp,
} from "./reads";
import type { SuggestedEvent } from "./suggestions";
import { archiveContext } from "./archive-context";
import { archiveEventHref } from "./attendee-paths";
import { authReturnHref } from "./auth-return.server";
import { facebookEventSource, type FacebookEventSource } from "./campaign-links";
import { archiveReturnLink } from "./archive-links";
import { waitlistPosition } from "./waitlist";

export interface KitEventDetailStore {
  dbForFn: (ctx: { env: Env }) => Promise<Db | null>;
  getEventFn: (db: Db, key: string) => Promise<PublicEvent | null>;
  getReviewEventFn?: (db: Db, key: string) => Promise<PublicEvent | null>;
  getEventRowFn?: (db: Db, key: string) => Promise<PublicEventRow | null>;
  goingFn?: (db: Db, row: PublicEventRow) => Promise<PublicEvent>;
  neighborsFn: (db: Db, event: Pick<PublicEvent, "id">, now?: Date) => Promise<EventNeighbors>;
  relatedFn: (db: Db, event: Pick<PublicEvent, "id" | "game">, now?: Date) => Promise<EventLink[]>;
  seriesFn?: typeof getEventSeriesContext;
  attendeesFn: (db: Db, eventId: number, page: number) => Promise<EventAttendee[]>;
  viewerRsvpFn: (db: Db, eventId: number, userId: string) => Promise<ViewerRsvp | null>;
  waitlistFn: (db: Db, eventId: number, userId: string | null) => Promise<number | null>;
  suggestionsFn: (env: Env, path: string) => Promise<SuggestedEvent[]>;
}

export interface KitEventDetailRequest {
  key: string;
  search: string;
  path: string;
  env: Env;
  session: KitRequestSession;
  joinResult: JoinResult | null;
  /** Called exactly once per resolution: SvelteKit throws on a double-set. */
  setHeaders: (headers: Record<string, string>) => void;
  store: KitEventDetailStore;
  now?: Date;
  requestId?: string;
}

export interface KitEventDetailLink {
  key: string;
  title: string;
  whenText: string;
  datetime: string;
  location: string | null;
  game: string | null;
  availability: string | null;
}

export interface KitEventDetailSeries {
  hosts: string[];
  previous: KitEventDetailLink | null;
  next: KitEventDetailLink | null;
}

export interface KitSeatCard {
  heading: string | null;
  tag: { tone: "warn"; text: string } | null;
  note: string | null;
}

export function kitSeatCard(
  closed: RsvpClosedReason | null,
  member: boolean,
  open: boolean,
  review: boolean,
): KitSeatCard {
  if (review) return { heading: null, tag: null, note: null };
  if (closed) return { heading: "RSVPs closed", tag: null, note: null };
  const tag = open ? null : { tone: "warn" as const, text: "Paused" };
  if (member) return { heading: "Your RSVP", tag, note: null };
  return {
    heading: "Log in to RSVP",
    tag,
    note: open ? "You'll come straight back here." : RSVP_COPY.paused,
  };
}

export { kitEventFacts } from "./kit-event-facts";

export interface KitEventDetailModel {
  seatCard: KitSeatCard;
  detailHtml: EventDetailHtml;
  review?: { banner: string; actions: string; rsvp: string };
  publishedNotice?: string;
  eventKey: string;
  title: string;
  game: string | null;
  description: string | null;
  shareDescription: string;
  accessibilityNotes: string | null;
  location: string | null;
  directionsUrl: string | null;
  organizerName: string | null;
  joinUrl: string | null;
  joinInstructions: string | null;
  status: string;
  isDraft: boolean;
  isPast: boolean;
  isOngoing?: boolean;
  isEnded: boolean;
  lifecycle: { date: string; endTime: string } | null;
  endedNext: { key: string; date: string } | null;
  liveTime?: { asOf: string; staleAt: string };
  goingCount: number;
  goingOccupancy: number;
  capacity: number | null;
  rsvpOpen: boolean;
  rsvpClosed: RsvpClosedReason | null;
  canonical: string;
  path: string;
  attendeesRefreshHref: string;
  archiveReturn?: { href: string; label: string } | null;
  robots: string | null;
  markdownAlternate?: string;
  icsUrl: string;
  googleCalendarUrl: string | null;
  copyLink: string;
  whenText: string;
  endsWhenText: string;
  durationText?: string | null;
  zoneLabel: string;
  timeDatetime: string;
  attendees: EventAttendee[];
  attendeesPaging: { page: number; prevHref: string | null; nextHref: string | null };
  answer: ViewerRsvp | null;
  waitlistPosition: number | null;
  neighbors: { previous: KitEventDetailLink | null; next: KitEventDetailLink | null };
  related: KitEventDetailLink[];
  series: KitEventDetailSeries | null;
  showJoinPitch: boolean;
  joinReturnTo: string;
  joinSource?: FacebookEventSource;
  joinResult: JoinResult | null;
  viewerAuthenticated: boolean;
  viewerMember: boolean;
  viewerModerator: boolean;
  viewerUsername: string | null;
  endsAt: string;
  jsonLd: string;
  siteJsonLd: string;
}

export interface KitEventDetailMissing {
  suggestions: EventMissingSuggestion[];
}

export type KitEventDetailOutcome =
  | { kind: "redirect"; location: string }
  | { kind: "gone"; model: EventGoneModel; status: 410; headers: Record<string, string> }
  | { kind: "missing"; model: KitEventDetailMissing; status: 404; headers: Record<string, string> }
  | { kind: "forbidden"; status: 403; headers: Record<string, string> }
  | { kind: "unavailable"; status: 503; headers: Record<string, string> }
  | { kind: "ok"; model: KitEventDetailModel; status: 200; headers: Record<string, string> };

export interface EventDetailErrorBody {
  message: string;
  gone?: EventGoneModel;
  missing?: EventMissingModel;
}

export function eventDetailErrorPayload(
  outcome: Extract<KitEventDetailOutcome, { kind: "gone" | "missing" }>,
): { status: 410 | 404; body: EventDetailErrorBody } {
  if (outcome.kind === "gone") {
    return { status: 410, body: { message: "This event was cancelled.", gone: outcome.model } };
  }
  return { status: 404, body: { message: "Not found", missing: outcome.model } };
}

export function eventDetailConsumesFlash(outcome: KitEventDetailOutcome, method: string): boolean {
  return method === "GET" && outcome.kind === "ok" && outcome.model.joinResult !== null;
}

export async function dispatchEventDetailRequest(
  request: Request,
  env: Env,
  render: () => Promise<Response>,
  guard: (
    request: Request,
    env: Env,
    requestId?: unknown,
  ) => Promise<Response | null> = kitPublicReadGuard,
  requestId?: unknown,
): Promise<Response> {
  const limited = await guard(request, env, requestId);
  if (limited) return limited;
  return render();
}

const NOINDEX = "noindex, nofollow";
const NO_STORE = "private, no-store";

export function kitEventDetailStore(env: Env): KitEventDetailStore {
  return {
    dbForFn: ({ env: bound }) => dbFor({ env: bound }),
    getEventFn: (db, key) => getPublicEvent(db, key),
    getEventRowFn: (db, key) => getPublicEventRow(db, key),
    goingFn: (db, row) => withGoingCount(db, row),
    getReviewEventFn: (db, key) => getEventForModeratorReview(db, key),
    neighborsFn: getEventNeighbors,
    relatedFn: listRelatedEvents,
    seriesFn: getEventSeriesContext,
    attendeesFn: (db, eventId, page) => listGoingAttendees(db, eventId, page, "with-lookahead"),
    viewerRsvpFn: (db, eventId, userId) => getViewerRsvp(db, eventId, userId),
    waitlistFn: (db, eventId, userId) =>
      userId ? waitlistPosition(db, eventId, userId) : Promise.resolve(null),
    suggestionsFn: (bound, path) => cachedNotFoundSuggestions(bound, path),
  };
}

export { formatEventWhen } from "./date-format";

function toLink(link: EventLink, now: Date, zone: string): KitEventDetailLink {
  return {
    key: link.eventKey,
    title: link.title,
    whenText: `${cardTimeLabel(link.startsAt, zone)} ${zone}`,
    datetime: link.startsAt.toISOString(),
    location: link.location,
    game: link.game || null,
    availability: eventLinkAvailability(link, now),
  };
}

function detailLifecycle(event: PublicEvent, timeZone: string): KitEventDetailModel["lifecycle"] {
  if (!instantIso(event.startsAt) || !instantIso(event.endsAt)) return null;
  const date = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    day: "numeric",
    month: "short",
    year: "numeric",
  });
  const clock = new Intl.DateTimeFormat("en-GB", { timeZone, timeStyle: "short" });
  const startDate = date.format(event.startsAt);
  const endDate = date.format(event.endsAt);
  const endTime = clock.format(event.endsAt);
  return {
    date: startDate,
    endTime: startDate === endDate ? endTime : `${endDate}, ${endTime}`,
  };
}

function endedNext(next: EventLink | null | undefined): KitEventDetailModel["endedNext"] {
  if (!next) return null;
  return {
    key: next.eventKey,
    date: new Intl.DateTimeFormat("en-GB", {
      timeZone: isValidZone(next.timezone) ? next.timezone : "UTC",
      weekday: "short",
      day: "numeric",
      month: "short",
    }).format(next.startsAt),
  };
}

function liveDetailTime(event: PublicEvent, now: Date): KitEventDetailModel["liveTime"] {
  if (!isOngoing(event, now)) return undefined;
  const staleAt = timeStaleAt("live", +now, +event.startsAt, +event.endsAt);
  if (staleAt === null || !Number.isFinite(staleAt)) return undefined;
  return { asOf: now.toISOString(), staleAt: new Date(staleAt).toISOString() };
}

async function settleCall<T>(read: () => PromiseLike<T>): Promise<T> {
  return read();
}

function reportDetailLoadFailure(err: unknown, requestId: string | undefined): void {
  if (typeof (err as { status?: unknown })?.status !== "number") {
    alertRequestError(err, { method: "GET", route: "/e/:key", requestId });
  }
}

/** The session bridge already swallowed the store's own error. */
const reportSessionUnavailable = (requestId: string | undefined): void =>
  reportDetailLoadFailure(new Error("Session unavailable"), requestId);

export async function resolveKitEventDetail(
  req: KitEventDetailRequest,
): Promise<KitEventDetailOutcome> {
  const { key, search, path, env, session, joinResult, setHeaders, store, requestId } = req;
  const appUrl = env.APP_URL;
  const now = req.now ?? new Date();

  const canonical = canonicalEventKey(key);
  if (canonical && canonical !== key) {
    setHeaders({});
    return { kind: "redirect", location: `/e/${encodeURIComponent(canonical)}${search}` };
  }

  if (eventKeyAllowed(key, appUrl)) {
    let db: Db | null;
    try {
      db = await store.dbForFn({ env });
    } catch (err) {
      reportDetailLoadFailure(err, requestId);
      const headers = { "cache-control": NO_STORE };
      setHeaders(headers);
      return { kind: "unavailable", status: 503, headers };
    }
    if (!db) {
      const headers = { "cache-control": NO_STORE };
      setHeaders(headers);
      return { kind: "unavailable", status: 503, headers };
    }
    const query = new URLSearchParams(search);
    const wantsReview = query.get("review") === "1";
    if (wantsReview && (session.status === "unknown" || !session.session?.moderator)) {
      const status = session.status === "unknown" ? 503 : 403;
      if (status === 503) reportSessionUnavailable(requestId);
      const headers = { "cache-control": NO_STORE, "x-robots-tag": NOINDEX };
      setHeaders(headers);
      return status === 503
        ? { kind: "unavailable", status, headers }
        : { kind: "forbidden", status, headers };
    }
    const readRow = wantsReview ? undefined : store.getEventRowFn;
    const readGoing = store.goingFn;
    let found: {
      row: Omit<PublicEvent, "goingCount" | "goingOccupancy">;
      going: () => Promise<PublicEvent>;
    } | null;
    const unavailable = (err: unknown): KitEventDetailOutcome => {
      reportDetailLoadFailure(err, requestId);
      const headers = { "cache-control": NO_STORE };
      setHeaders(headers);
      return { kind: "unavailable", status: 503, headers };
    };
    try {
      if (readRow && readGoing) {
        const row = await readRow(db, key);
        found = row && { row, going: () => readGoing(db, row) };
      } else {
        const event = wantsReview
          ? await (store.getReviewEventFn ?? store.getEventFn)(db, key)
          : await store.getEventFn(db, key);
        found = event && { row: event, going: async () => event };
      }
    } catch (err) {
      return unavailable(err);
    }
    if (found) {
      const { row } = found;
      if (row.status === "cancelled" && !wantsReview) {
        const acceptKey = (key: string) =>
          eventKeyAllowed(key, appUrl) && (canonicalEventKey(key) ?? key) === key;
        const readSeries = store.seriesFn ?? getEventSeriesContext;
        const [relatedRead, seriesRead, counted] = await Promise.allSettled([
          settleCall(() => store.relatedFn(db, row, now)),
          settleCall(() => readSeries(db, row, now, acceptKey)),
          settleCall(found.going),
        ]);
        if (counted.status === "rejected") return unavailable(counted.reason);
        const event = counted.value;
        let related: EventLink[] = [];
        if (relatedRead.status === "fulfilled") related = relatedRead.value;
        else {
          console.warn("Event alternatives unavailable; serving the empty list.", {
            request_id: safeRequestId(requestId),
            exception: exceptionClass(relatedRead.reason),
          });
        }
        let upcoming: EventLink | null = null;
        if (seriesRead.status === "fulfilled") upcoming = seriesRead.value?.upcoming ?? null;
        else {
          console.warn("Event next date unavailable; serving cancellation without it.", {
            request_id: safeRequestId(requestId),
            exception: exceptionClass(seriesRead.reason),
          });
        }
        const headers = { "cache-control": NO_STORE, "x-robots-tag": NOINDEX };
        setHeaders(headers);
        return {
          kind: "gone",
          status: 410,
          headers,
          model: eventGoneModel(event, related, appUrl, upcoming),
        };
      }
      if (session.status === "unknown") {
        reportSessionUnavailable(requestId);
        const headers = { "cache-control": NO_STORE };
        setHeaders(headers);
        return { kind: "unavailable", status: 503, headers };
      }
      const viewer = session.session;
      if (row.status === "draft" && !viewer?.moderator) {
        const headers: Record<string, string> = { "cache-control": NO_STORE };
        setHeaders(headers);
        return { kind: "forbidden", status: 403, headers };
      }
      const member = viewer?.member === true;
      const attendeePage = parseAttendeePageParam(new URLSearchParams(search).get("attendees"));
      const archive = archiveContext(search);
      const neighborsSettled = store.neighborsFn(db, row, now).then(
        (neighbors) => neighbors,
        (): EventNeighbors => ({ previous: null, next: null }),
      );
      const relatedSettled = store.relatedFn(db, row, now).then(
        (related) => related,
        (): EventLink[] => [],
      );
      const ended = (row.status === "past" || row.status === "published") && row.endsAt <= now;
      const seriesSettled = (store.seriesFn ?? getEventSeriesContext)(
        db,
        row,
        ended ? now : undefined,
      ).then(
        (series) => series,
        (): EventSeriesContext | null => null,
      );
      const countsRead = settleCall(found.going);
      const attendeesRead: Promise<EventAttendee[]> = member
        ? settleCall(() => store.attendeesFn(db, row.id, attendeePage))
        : Promise.resolve([]);
      const positionRead = viewer
        ? settleCall(() => store.waitlistFn(db, row.id, viewer.userId))
        : Promise.resolve(null);
      const answerRead =
        viewer && member
          ? settleCall(() => store.viewerRsvpFn(db, row.id, viewer.userId))
          : Promise.resolve(null);
      const drained = Promise.allSettled([
        neighborsSettled,
        relatedSettled,
        seriesSettled,
        countsRead,
        attendeesRead,
        positionRead,
        answerRead,
      ]);
      const [counted] = await Promise.allSettled([countsRead]);
      if (counted.status === "rejected") {
        await drained;
        return unavailable(counted.reason);
      }
      const event = counted.value;
      const [neighbors, related, series, attendeeRows, position, answer] = await Promise.all([
        neighborsSettled,
        relatedSettled,
        seriesSettled,
        attendeesRead,
        positionRead,
        answerRead,
      ]);
      if (member) declareMemberResult(attendeeRows.map((attendee) => attendee.id));
      const attendees = attendeeRows.slice(0, ATTENDEE_PAGE_SIZE);
      const attendeesPaging = {
        page: attendeePage,
        prevHref:
          attendeePage > 1
            ? archiveEventHref(
                event.eventKey,
                archive,
                attendees.length === 0 ? 1 : attendeePage - 1,
                wantsReview,
              )
            : null,
        nextHref:
          attendeeRows.length > ATTENDEE_PAGE_SIZE
            ? archiveEventHref(event.eventKey, archive, attendeePage + 1, wantsReview)
            : null,
      };
      const rsvpClosed: RsvpClosedReason | null =
        event.status === "draft"
          ? "draft"
          : event.status !== "published" || event.endsAt <= now
            ? "past"
            : null;
      const pagePath = `/e/${event.eventKey}`;
      const pageCanonical = canonicalUrl(appUrl, pagePath);
      const review = wantsReview ? savedEventReview(event, now, search) : null;
      const zoneLabel = effectiveZone(event.timezone);
      const liveTime = liveDetailTime(event, now);
      const nextInRecord = ended ? endedNext(series?.upcoming) : null;
      const canLink = (link: EventLink) =>
        !ended || (link.eventKey !== nextInRecord?.key && isRenderableEventWindow(link));
      const discoveryLink = (link: EventLink | null) =>
        link && canLink(link) ? toLink(link, now, zoneLabel) : null;
      const robots = review || event.status === "draft" || event.status === "past" ? NOINDEX : null;
      const headers: Record<string, string> = {
        "cache-control": NO_STORE,
        vary: "Cookie",
        ...(robots ? { "x-robots-tag": robots } : {}),
      };
      setHeaders(headers);
      return {
        kind: "ok",
        status: 200,
        headers,
        model: withEventDetailHtml({
          ...(viewer?.moderator &&
          event.status === "published" &&
          !review &&
          new URLSearchParams(search).get("published") === "1"
            ? { publishedNotice: renderEventPublishedNoticeHtml() }
            : {}),
          ...(review
            ? {
                review: {
                  banner: renderSavedEventReviewHtml(review),
                  actions: renderSavedEventReviewHtml(review, "actions"),
                  rsvp: renderSavedEventReviewHtml(review, "rsvp"),
                },
              }
            : {}),
          eventKey: event.eventKey,
          title: event.title,
          game: event.game,
          description: event.description,
          shareDescription: event.description || "An event at Together We Own.",
          accessibilityNotes: event.accessibilityNotes?.trim() || null,
          location: event.location,
          directionsUrl: event.location ? directionsUrl(event.location) : null,
          organizerName: event.organizer_name ?? null,
          joinUrl: event.join_url ?? null,
          joinInstructions: event.join_instructions ?? null,
          status: event.status,
          isDraft: event.status === "draft",
          isPast: event.status === "past",
          isOngoing: Boolean(liveTime),
          isEnded: ended,
          lifecycle: ended ? detailLifecycle(event, zoneLabel) : null,
          endedNext: nextInRecord,
          ...(liveTime ? { liveTime } : {}),
          goingCount: event.goingCount,
          goingOccupancy: event.goingOccupancy,
          capacity: event.capacity,
          rsvpOpen: event.rsvpOpen,
          rsvpClosed,
          seatCard: kitSeatCard(rsvpClosed, member, event.rsvpOpen, Boolean(review)),
          canonical: pageCanonical,
          path: pagePath,
          attendeesRefreshHref: archiveEventHref(
            event.eventKey,
            archive,
            attendeePage,
            wantsReview,
          ),
          archiveReturn: archiveReturnLink(archive),
          robots,
          ...(event.status === "draft" ? {} : { markdownAlternate: `/e/${event.eventKey}.md` }),
          icsUrl: `/events/${event.eventKey}.ics`,
          googleCalendarUrl:
            isWireInstant(event.startsAt) && isWireInstant(event.endsAt)
              ? googleCalendarUrl(event)
              : null,
          copyLink: pageCanonical,
          whenText: formatDetailWhen(event.startsAt, event.timezone),
          endsWhenText: formatDetailWhen(event.endsAt, event.timezone),
          durationText: formatElapsedDuration(event.endsAt.getTime() - event.startsAt.getTime()),
          zoneLabel,
          timeDatetime: instantIso(event.startsAt),
          attendees,
          attendeesPaging,
          answer,
          waitlistPosition: position,
          neighbors: {
            previous: discoveryLink(neighbors.previous),
            next:
              ended && neighbors.next && series?.memberIds?.includes(neighbors.next.id)
                ? null
                : discoveryLink(neighbors.next),
          },
          related: related.filter(canLink).map((link) => toLink(link, now, zoneLabel)),
          series: series
            ? {
                hosts: series.hosts,
                previous: discoveryLink(series.previous),
                next: ended ? null : discoveryLink(series.next),
              }
            : null,
          showJoinPitch: !viewer,
          joinSource: facebookEventSource(query),
          joinReturnTo: authReturnHref(
            event.eventKey,
            archive,
            attendeePage,
            MAX_RETURN_DESTINATION_BYTES,
          ),
          joinResult,
          viewerAuthenticated: viewer != null,
          viewerMember: member,
          viewerModerator: viewer?.moderator === true,
          viewerUsername: viewer?.username ?? null,
          endsAt: instantIso(event.endsAt),
          jsonLd: eventJsonLd(event, appUrl),
          siteJsonLd: siteJsonLd(appUrl),
        }),
      };
    }
  }
  let suggestions: SuggestedEvent[] = [];
  try {
    suggestions = await store.suggestionsFn(env, path);
  } catch {
    suggestions = [];
  }
  const headers = { "cache-control": NO_STORE, "x-robots-tag": NOINDEX };
  setHeaders(headers);
  return {
    kind: "missing",
    status: 404,
    headers,
    model: {
      suggestions: suggestions.map((suggestion) => ({
        key: suggestion.key,
        title: suggestion.title,
        whenText: `${suggestion.startsAt.toISOString().slice(0, 16).replace("T", " ")} UTC`,
        datetime: suggestion.startsAt.toISOString(),
        location: suggestion.location,
      })),
    },
  };
}
