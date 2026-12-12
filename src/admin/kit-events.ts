import {
  EVENT_PAGE_SIZE,
  eventEmptyText,
  pageTitleDuplicates,
  sameTitleSuffix,
  type EventListQuery,
} from "./event-list";
import { renderRsvpPauseReviewHtml } from "./rsvp-review";
import type { EventListRow } from "./store-event-reads";

/** One events-table row with its timestamps pre-rendered, exactly as the
 * Hono page emits them (<time datetime=ISO>ISO</time>). A stored instant
 * Postgres can hold but a JS Date cannot represent (infinity, out-of-range
 * years) decodes to an Invalid Date: it renders as "" so the page shows its
 * unrenderable-time placeholder and the row stays listed for repair,
 * instead of one bad row throwing the whole inventory. */
export type KitEventListRow = {
  eventKey: string;
  title: string;
  game: string | null;
  status: string;
  startsAt: string;
  endsAt: string;
  capacity: number | null;
  rsvpOpen: boolean;
  goingCount: number;
};

export type KitEventListView = {
  query: EventListQuery;
  rows: KitEventListRow[];
  hasNext: boolean;
  emptyText: string;
  pauseReviews: Record<string, string>;
};

export function renderableIso(instant: Date): string {
  return Number.isFinite(instant.getTime()) ? instant.toISOString() : "";
}

export function serializeEventListRow(row: EventListRow): KitEventListRow {
  return {
    eventKey: row.eventKey,
    title: row.title,
    game: row.game,
    status: row.status,
    startsAt: renderableIso(row.startsAt),
    endsAt: renderableIso(row.endsAt),
    capacity: row.capacity,
    rsvpOpen: row.rsvpOpen,
    goingCount: row.goingCount,
  };
}

export function buildEventListView(
  query: EventListQuery,
  fetched: EventListRow[],
): KitEventListView {
  const duplicates = pageTitleDuplicates(fetched.slice(0, EVENT_PAGE_SIZE));
  const pauseReviews: Record<string, string> = {};
  for (const row of fetched.slice(0, EVENT_PAGE_SIZE)) {
    if (row.status === "published" && row.rsvpOpen) {
      const iso = Number.isFinite(row.startsAt.getTime()) ? row.startsAt.toISOString() : null;
      pauseReviews[row.eventKey] = renderRsvpPauseReviewHtml(
        row.title,
        row.eventKey,
        sameTitleSuffix(row.title, iso, duplicates),
      );
    }
  }
  return {
    query,
    rows: fetched.slice(0, EVENT_PAGE_SIZE).map(serializeEventListRow),
    hasNext: fetched.length > EVENT_PAGE_SIZE,
    emptyText: eventEmptyText(query),
    pauseReviews,
  };
}
