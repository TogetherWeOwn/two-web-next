import { inject } from "vitest";
import type { EventGoneModel } from "../../src/kit-event-states";
import type { Db } from "../../src/db/index";
import type { Env, Session } from "../../src/env";
import { archiveEventHref, type ArchiveContext } from "../../src/events/attendee-paths";
import { resolveKitEventDetail, type KitEventDetailModel } from "../../src/events/kit-detail";
import type { CalRow } from "../../src/events/pages-calendar-row";
import type {
  EventAttendee,
  EventNeighbors,
  EventLink,
  EventSeriesContext,
  PublicEvent,
  ViewerRsvp,
} from "../../src/events/reads";
import type { CalendarState } from "../../src/islands/contracts";
import type { KitEventsLoadData } from "../../src/kit-events";
import type { PastArchiveEvent } from "../../src/kit-past-events";
import { canonicalUrl } from "../../src/seo";
import type { CalendarGridProps } from "../../web/src/lib/calendar-grid";
import type { CalendarListCard, CalendarViewer } from "../../web/src/lib/calendar-list";
import { projectEventsCalendar } from "../../web/src/lib/server/events-calendar";
import { model } from "../fixtures/schedule-availability";
import { renderEventsHtml } from "./kit-events-html";

interface EventRenderers {
  renderEventGone(model: EventGoneModel): string;
  renderEventDetail(model: KitEventDetailModel): string;
  renderEventRsvp(model: Partial<KitEventDetailModel>): string;
  renderPastEvents(data: {
    rows: PastArchiveEvent[];
    page: number;
    hasMore: boolean;
    totalPages: number;
    appUrl: string;
  }): string;
  renderCalendarGrid(props: CalendarGridProps): string;
  renderCalendarCard(props: CalendarViewer & { e: CalendarListCard; isPast: boolean }): string;
}

const pages = (await import(/* @vite-ignore */ inject("sitePages"))) as EventRenderers;
export const { renderEventDetail, renderPastEvents, renderEventGone } = pages;

interface EventFixture {
  e: PublicEvent;
  appUrl: string;
  session?: Session | null;
  member?: boolean;
  attendees?: EventAttendee[];
  attendeePage?: number;
  archive?: ArchiveContext;
  review?: boolean;
  answer?: ViewerRsvp | null;
  waitlistPosition?: number | null;
  neighbors?: EventNeighbors;
  related?: EventLink[];
  series?: EventSeriesContext | null;
  now?: Date;
  joinResult?: KitEventDetailModel["joinResult"];
}

export async function eventPageModel(input: EventFixture) {
  const { e, member = false, session } = input;
  const viewer = session
    ? { ...session, userId: session.id }
    : member
      ? { userId: "1", member, moderator: false, username: "Member", avatar: null }
      : null;
  const path = `/e/${e.eventKey}`;
  const search = new URL(
    archiveEventHref(e.eventKey, input.archive, input.attendeePage, input.review),
    input.appUrl,
  ).search;
  const outcome = await resolveKitEventDetail({
    // Keep lookup valid while rendering arbitrary stored keys in escaping tests.
    key: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
    path,
    search,
    now: input.now,
    env: { APP_URL: input.appUrl } as Env,
    session: viewer
      ? { status: "authenticated", session: viewer }
      : { status: "guest", session: null },
    joinResult: input.joinResult ?? null,
    setHeaders: () => {},
    store: {
      dbForFn: async () => ({}) as Db,
      getEventFn: async () => e,
      neighborsFn: async () => input.neighbors ?? { previous: null, next: null },
      relatedFn: async () => input.related ?? [],
      seriesFn: async () => input.series ?? null,
      attendeesFn: async () => input.attendees ?? [],
      viewerRsvpFn: async () => input.answer ?? null,
      waitlistFn: async () => input.waitlistPosition ?? null,
      suggestionsFn: async () => [],
    },
  });
  if (outcome.kind !== "ok") throw new Error(`Fixture expected detail, got ${outcome.kind}`);
  return outcome.model;
}

export async function renderEventPage(input: EventFixture) {
  return renderEventDetail(await eventPageModel(input));
}

export function renderRsvpButton({
  e,
  member,
  answer,
  returnTo,
  attendeePage = 1,
  now = new Date(),
  waitlistPosition = null,
}: {
  e: PublicEvent;
  member: boolean;
  answer: ViewerRsvp | null;
  returnTo: string;
  attendeePage?: number;
  now?: Date;
  waitlistPosition?: number | null;
}) {
  return pages.renderEventRsvp({
    eventKey: e.eventKey,
    capacity: e.capacity,
    goingOccupancy: e.goingOccupancy,
    rsvpOpen: e.rsvpOpen,
    rsvpClosed:
      e.status === "cancelled" || e.status === "draft"
        ? e.status
        : e.status === "past" || e.endsAt <= now
          ? "past"
          : null,
    answer,
    waitlistPosition,
    viewerMember: member,
    joinReturnTo: returnTo,
    attendeesPaging: { page: attendeePage, prevHref: null, nextHref: null },
  });
}

export async function renderCalendarPage(
  data: Omit<
    KitEventsLoadData,
    "moderator" | "session" | "canonical" | "loginReturnTo" | "joinResult" | "queryTooLong"
  > &
    Partial<KitEventsLoadData>,
) {
  return (
    await renderEventsHtml(
      {
        session: null,
        moderator: false,
        joinResult: null,
        queryTooLong: false,
        loginReturnTo: "/events",
        canonical: canonicalUrl(data.appUrl, "/events"),
        ...data,
      },
      {},
    )
  ).body;
}

export function renderCalCard({
  e,
  zone,
  now = new Date(),
  isPast,
  q = "",
  ...viewer
}: CalendarViewer & { e: CalRow; zone: string; now?: Date; isPast: boolean; q?: string }) {
  const { upcoming } = projectEventsCalendar({ ...model([e], { q }), zone, now });
  return pages.renderCalendarCard({ e: upcoming[0]!, isPast, ...viewer });
}

export function renderMonthGrid({
  state,
  zone,
  now = new Date(),
  rows,
}: {
  state: CalendarState;
  zone: string;
  now?: Date;
  rows: CalRow[];
}) {
  const { weeks } = projectEventsCalendar({ ...model(rows, state), state, zone, now });
  return pages.renderCalendarGrid({ state, zone, now, weeks });
}
