import type { Db } from "../db/index";
import { isDatabaseUnavailable } from "../db/errors";
import { alertRequestError } from "../alerts";
import { eventKeyAllowed } from "../events/keys";
import type { AdminEventEditPage } from "../site-page";
import {
  parseRosterQuery,
  ROSTER_PAGE_SIZE,
  ROSTER_STATUSES,
  rosterEmptyText,
  rosterRangeText,
  rosterRecovery,
  rosterUrl,
  sortHeaderAriaLabel,
  type ListParams,
  type RosterQuery,
  type RosterSort,
  type RosterStatus,
  type SortOrder,
} from "./table-list";
import { isKnownTimezone, utcToWall } from "./validation-wall-time";
import { eventSaveBaseline, SAVE_BASELINE_FIELD, type EventSaveSnapshot } from "./save-baseline";
import { rosterWaitlistHint } from "./roster-copy";
import { formatAdminTime } from "./chronology";

export type KitEventEditValues = {
  [SAVE_BASELINE_FIELD]: string;
  title: string;
  game: string;
  description: string;
  accessibility_notes: string;
  starts_at: string;
  ends_at: string;
  timezone: string;
  location: string;
  organizer_name: string;
  join_url: string;
  join_instructions: string;
  capacity: string;
};

export type KitEventEditRosterEntry = {
  member: string;
  status: string;
  waitlistPosition: number | null;
  answeredAt: string | null;
};

export type KitEventEditSortHeader = {
  key: RosterSort;
  label: string;
  url: string;
  active: boolean;
  ariaSort: "ascending" | "descending" | "none";
  linkLabel: string;
  marker: string;
};

export type KitEventEditStatusOption = {
  value: RosterStatus;
  label: string;
  selected: boolean;
};

export type KitEventEditRosterView = {
  total: number;
  query: RosterQuery;
  entries: KitEventEditRosterEntry[];
  rangeStart: number;
  rangeEnd: number;
  rangeText: string;
  statusOptions: KitEventEditStatusOption[];
  hasPrev: boolean;
  hasNext: boolean;
  prevUrl: string | null;
  nextUrl: string | null;
  clearUrl: string | null;
  firstUrl: string | null;
  emptyText: string | null;
  sortHeaders: KitEventEditSortHeader[];
  waitlistHint: string;
  searchAction: string;
};

export type EventEditorView = {
  key: string;
  title: string;
  status: string;
  values: Record<string, string>;
  errors: Record<string, string>;
  hasErrors: boolean;
  isDraft: boolean;
  showPublish: boolean;
  showCancel: boolean;
  rsvpAction: "rsvp-pause" | "rsvp-reopen" | null;
  seriesNote: string | null;
  endsAt: string;
  /** The saved version this page shows. Null on a refused save, whose form shows an older one. */
  updatedAt: string | null;
  savedNotice?: boolean;
  saveRefused?: { reason: "stale" | "unverified"; savedAt: string | null };
  roster?: KitEventEditRosterView;
  rosterHiddenNotice?: boolean;
};

export type KitEventEditView = EventEditorView & {
  values: KitEventEditValues;
  roster: KitEventEditRosterView;
};

export type KitEventEditOutcome =
  | { kind: "notFound" }
  | { kind: "unavailable" }
  | { kind: "ok"; view: KitEventEditView };

export type KitEventEditRow = EventSaveSnapshot & {
  recurrenceFrequency: string | null;
};

export type KitEventEditRosterRow = {
  username: string | null;
  status: string;
  answeredAt: Date;
  waitlistPosition?: number | null;
};

export type KitEventEditDeps = {
  appUrl?: string;
  db: Db | null;
  get: (db: Db, key: string) => Promise<KitEventEditRow | null>;
  list: (
    db: Db,
    eventKey: string,
    query: RosterQuery,
  ) => Promise<{ rows: KitEventEditRosterRow[]; total: number }>;
  now?: Date;
};

function sortHeader(eventKey: string, query: RosterQuery, key: RosterSort, label: string) {
  const active = query.sort === key;
  const next: SortOrder = active && query.order === "asc" ? "desc" : "asc";
  return {
    key,
    label,
    url: rosterUrl(eventKey, query, { sort: key, order: next, page: 1 }),
    active,
    ariaSort: (active ? (query.order === "asc" ? "ascending" : "descending") : "none") as
      | "ascending"
      | "descending"
      | "none",
    linkLabel: sortHeaderAriaLabel(label, next),
    marker: active ? (query.order === "asc" ? " ↑" : " ↓") : "",
  };
}

function eventEditorView<Values extends Record<string, string>>(
  row: KitEventEditRow,
  values: Values,
  errors: Record<string, string>,
  now: Date,
) {
  const hasErrors = Object.keys(errors).length > 0;
  const endFinite = Number.isFinite(row.endsAt.getTime());
  const rsvpAction: EventEditorView["rsvpAction"] =
    row.status === "published" && endFinite && row.endsAt > now
      ? row.rsvpOpen
        ? "rsvp-pause"
        : "rsvp-reopen"
      : null;
  return {
    key: row.eventKey,
    title: row.title,
    status: row.status,
    values,
    errors,
    hasErrors,
    isDraft: hasErrors,
    showPublish: row.status === "draft",
    showCancel: row.status === "draft" || row.status === "published",
    rsvpAction,
    seriesNote: row.recurrenceFrequency
      ? `Part of a ${row.recurrenceFrequency} series. Moving this event moves the not-yet-started occurrences by the same amount.`
      : null,
    endsAt: endFinite ? row.endsAt.toISOString() : "",
    updatedAt:
      row.updatedAt && Number.isFinite(row.updatedAt.getTime())
        ? row.updatedAt.toISOString()
        : null,
  };
}

/** The editor of an event whose save, publish or duplicate was refused. */
export function refusedEventEditorView(
  page: Omit<AdminEventEditPage, "kind" | "row"> & { row: KitEventEditRow },
  now = new Date(),
): EventEditorView {
  const { row, errors, saveRefused, rosterHiddenNotice } = page;
  const values: Record<string, string> = {};
  for (const [name, value] of Object.entries(page.values)) {
    if (typeof value === "string") values[name] = value;
  }
  const view = eventEditorView(row, values, errors, now);
  if (!saveRefused) return { ...view, rosterHiddenNotice };
  return {
    ...view,
    isDraft: true,
    rosterHiddenNotice,
    updatedAt: null,
    saveRefused: { reason: saveRefused, savedAt: view.updatedAt },
  };
}

export async function resolveKitEventEdit(
  rawKey: string,
  rawQuery: ListParams,
  deps: KitEventEditDeps,
): Promise<KitEventEditOutcome> {
  if (!rawKey || (deps.appUrl !== undefined && !eventKeyAllowed(rawKey, deps.appUrl))) {
    return { kind: "notFound" };
  }
  if (!deps.db) return { kind: "unavailable" };
  let row: KitEventEditRow | null;
  try {
    row = await deps.get(deps.db, rawKey);
  } catch (err) {
    alertRequestError(err, { method: "GET", route: "/admin/events/:key" });
    if (isDatabaseUnavailable(err)) return { kind: "unavailable" };
    throw err;
  }
  if (!row) return { kind: "notFound" };
  const query = parseRosterQuery(rawQuery);
  let roster: { rows: KitEventEditRosterRow[]; total: number };
  try {
    roster = await deps.list(deps.db, row.eventKey, query);
  } catch (err) {
    alertRequestError(err, { method: "GET", route: "/admin/events/:key" });
    if (isDatabaseUnavailable(err)) return { kind: "unavailable" };
    throw err;
  }
  const now = deps.now ?? new Date();
  const entries = roster.rows.map((r) => ({
    member: r.username?.trim() || "Unknown member",
    status: r.status,
    waitlistPosition: r.status === "waitlisted" ? (r.waitlistPosition ?? null) : null,
    answeredAt: formatAdminTime(r.answeredAt).iso,
  }));
  const rangeStart = entries.length > 0 ? (query.page - 1) * ROSTER_PAGE_SIZE + 1 : 0;
  const rangeEnd = entries.length > 0 ? (query.page - 1) * ROSTER_PAGE_SIZE + entries.length : 0;
  const hasPrev = query.page > 1;
  const hasNext = query.page * ROSTER_PAGE_SIZE < roster.total;
  const endFinite = Number.isFinite(row.endsAt.getTime());
  const recovery = rosterRecovery(row.eventKey, query, entries.length, roster.total);
  const knownTimezone = isKnownTimezone(row.timezone);
  const startFinite = Number.isFinite(row.startsAt.getTime());
  const values: KitEventEditValues = {
    [SAVE_BASELINE_FIELD]: await eventSaveBaseline(row),
    title: row.title,
    game: row.game ?? "",
    description: row.description ?? "",
    accessibility_notes: row.accessibilityNotes ?? "",
    starts_at: knownTimezone && startFinite ? utcToWall(row.startsAt, row.timezone) : "",
    ends_at: knownTimezone && endFinite ? utcToWall(row.endsAt, row.timezone) : "",
    timezone: row.timezone,
    location: row.location ?? "",
    organizer_name: row.organizer_name ?? "",
    join_url: row.join_url ?? "",
    join_instructions: row.join_instructions ?? "",
    capacity: row.capacity === null ? "" : String(row.capacity),
  };
  return {
    kind: "ok",
    view: {
      ...eventEditorView(row, values, {}, now),
      savedNotice: rawQuery.saved === "1" && row.status === "draft",
      roster: {
        total: roster.total,
        query,
        entries,
        rangeStart,
        rangeEnd,
        rangeText: rosterRangeText(rangeStart, rangeEnd, roster.total),
        statusOptions: ROSTER_STATUSES.map((o) => ({
          value: o.value,
          label: o.label,
          selected: o.value === query.status,
        })),
        hasPrev,
        hasNext,
        prevUrl: hasPrev ? rosterUrl(row.eventKey, query, { page: query.page - 1 }) : null,
        nextUrl: hasNext ? rosterUrl(row.eventKey, query, { page: query.page + 1 }) : null,
        clearUrl: recovery.clearUrl,
        firstUrl: recovery.firstUrl,
        emptyText:
          entries.length === 0
            ? roster.total > 0
              ? "No RSVPs on this page."
              : rosterEmptyText(query)
            : null,
        sortHeaders: [
          sortHeader(row.eventKey, query, "status", "Status"),
          sortHeader(row.eventKey, query, "answered", "Answered (UTC)"),
          sortHeader(row.eventKey, query, "waitlist", "Waitlist position"),
        ],
        waitlistHint: rosterWaitlistHint,
        searchAction: `/admin/events/${row.eventKey}#rsvp-roster`,
      },
    },
  };
}
