import { type Context } from "../http/context";
import { badRequest } from "../errors";
import { eventKeyAllowed } from "../events/keys";
import { renderSitePage } from "../site-page";
import { dbFor } from "./db";
import { eventNotFound, writeUnavailable } from "./error-pages";
import { DEFAULT_EVENT_TIMEZONE } from "./event-timezone";
import { parsedForm } from "./form";
import type { QueuePreviewVars } from "./queue-preview";
import {
  eventSaveBaseline,
  isSaveBaseline,
  SAVE_BASELINE_FIELD,
  StaleSaveError,
} from "./save-baseline";
import { type EventRow, getEvent, NotFoundError, updateEvent } from "./store";
import { dirty } from "./store-shared";
import {
  isKnownTimezone,
  parseHumanEventForm,
  utcToWall,
  ValidationError,
  wallToUtc,
} from "./validation";
import { dispatchWriteBack } from "./writeback";

export async function eventValues(row: EventRow): Promise<Record<string, unknown>> {
  const knownTimezone = isKnownTimezone(row.timezone);
  return {
    [SAVE_BASELINE_FIELD]: await eventSaveBaseline(row),
    title: row.title,
    game: row.game ?? "",
    description: row.description ?? "",
    accessibility_notes: row.accessibilityNotes ?? "",
    starts_at:
      knownTimezone && Number.isFinite(row.startsAt.getTime())
        ? utcToWall(row.startsAt, row.timezone)
        : "",
    ends_at:
      knownTimezone && Number.isFinite(row.endsAt.getTime())
        ? utcToWall(row.endsAt, row.timezone)
        : "",
    timezone: row.timezone,
    location: row.location ?? "",
    organizer_name: row.organizer_name ?? "",
    join_url: row.join_url ?? "",
    join_instructions: row.join_instructions ?? "",
    capacity: row.capacity === null ? "" : String(row.capacity),
  };
}

function savedTimes(row: EventRow) {
  return {
    startsAtUtc: Number.isFinite(row.startsAt.getTime()) ? row.startsAt.toISOString() : undefined,
    endsAtUtc: Number.isFinite(row.endsAt.getTime()) ? row.endsAt.toISOString() : undefined,
  };
}

/** The same save sent again after its answer was lost: the record already holds every value. */
function alreadySaved(row: EventRow, values: Record<string, unknown>): boolean {
  try {
    const { startsAtUtc, endsAtUtc, ...input } = parseHumanEventForm(values, savedTimes(row));
    const submitted = { ...input, startsAt: startsAtUtc, endsAt: endsAtUtc };
    return Object.keys(dirty<Record<string, unknown>>(row, submitted)).length === 0;
  } catch (err) {
    if (err instanceof ValidationError) return false;
    throw err;
  }
}

function eventSaved(c: Context<QueuePreviewVars>, row: EventRow) {
  return c.redirect(
    `/admin/events/${row.eventKey}${row.status === "draft" ? "?saved=1" : ""}`,
    303,
  );
}

export async function submitEventUpdate(c: Context<QueuePreviewVars>, key: string) {
  const db = await dbFor(c);
  if (!db) return writeUnavailable(c);
  if (!eventKeyAllowed(key, c.env.APP_URL)) return eventNotFound(c);
  const existing = await getEvent(db, key);
  if (!existing) return eventNotFound(c);
  const values = await parsedForm(c);
  if (!values) return badRequest(c);
  const baseline = values[SAVE_BASELINE_FIELD];
  if (!isSaveBaseline(baseline)) return refusedEventSave(c, existing, values, 400);
  if (baseline !== (await eventSaveBaseline(existing))) {
    return refusedEventSave(c, existing, values, 409);
  }
  try {
    const input = parseHumanEventForm(values, savedTimes(existing));
    const { row, writeBack, childWriteBacks } = await updateEvent(
      db,
      c.get("adminActor"),
      key,
      input,
      baseline,
    );
    if (writeBack) await dispatchWriteBack(c.env, writeBack, c.get("requestId"));
    for (const wb of childWriteBacks) await dispatchWriteBack(c.env, wb, c.get("requestId"));
    return eventSaved(c, row);
  } catch (err) {
    if (err instanceof NotFoundError) return eventNotFound(c);
    if (err instanceof StaleSaveError) {
      return refusedEventSave(c, err.current as EventRow, values, 409);
    }
    if (err instanceof ValidationError) {
      return eventDraft(c, existing, values, err.fields, 422);
    }
    throw err;
  }
}

function orderingDefinitelyInvalid(
  startWall: unknown,
  endWall: unknown,
  timezone: string,
): boolean {
  if (typeof startWall !== "string" || typeof endWall !== "string") return true;
  try {
    const start = wallToUtc(startWall, timezone, "earlier").getTime();
    const end = wallToUtc(endWall, timezone, "later").getTime();
    return end + 59_999 <= start;
  } catch {
    return true;
  }
}

function refusedEventSave(
  c: Context<QueuePreviewVars>,
  row: EventRow,
  values: Record<string, unknown>,
  status: 400 | 409,
) {
  if (status === 409 && alreadySaved(row, values)) return eventSaved(c, row);
  let errors: Record<string, string> = {};
  try {
    parseHumanEventForm(values);
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    errors = { ...err.fields };
    const timezone =
      typeof values.timezone === "string" && values.timezone.trim()
        ? values.timezone.trim()
        : DEFAULT_EVENT_TIMEZONE;
    if (
      errors.ends_at === "The end is after the start." &&
      !orderingDefinitelyInvalid(values.starts_at, values.ends_at, timezone)
    ) {
      delete errors.ends_at;
    }
  }
  return eventDraft(c, row, values, errors, status);
}

function eventDraft(
  c: Context<QueuePreviewVars>,
  row: EventRow,
  values: Record<string, unknown>,
  errors: Record<string, string>,
  status: 400 | 409 | 422,
) {
  return c.html(
    renderSitePage({
      kind: "admin-event-edit",
      row,
      values,
      errors,
      rosterHiddenNotice: true,
      saveRefused: status === 422 ? undefined : status === 409 ? "stale" : "unverified",
    }),
    status,
  );
}
