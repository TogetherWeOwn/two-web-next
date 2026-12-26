import { EVENT_PAGE_SIZE, eventEmptyText, type EventListQuery } from "./event-list";
import type { EventListRow } from "./store-event-reads";

/** One events-table row with pre-rendered timestamps (<time datetime=ISO>ISO</time>). A stored instant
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
  updatedAt: string;
};

export type KitEventListView = {
  query: EventListQuery;
  rows: KitEventListRow[];
  hasNext: boolean;
  emptyText: string;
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
    updatedAt: renderableIso(row.updatedAt),
  };
}

export function buildEventListView(
  query: EventListQuery,
  fetched: EventListRow[],
): KitEventListView {
  return {
    query,
    rows: fetched.slice(0, EVENT_PAGE_SIZE).map(serializeEventListRow),
    hasNext: fetched.length > EVENT_PAGE_SIZE,
    emptyText: eventEmptyText(query),
  };
}
