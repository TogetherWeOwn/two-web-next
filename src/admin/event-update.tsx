import type { Context } from "hono";
import { badRequest } from "../errors";
import { eventKeyAllowed } from "../events/keys";
import { dbFor } from "./db";
import { eventNotFound, writeUnavailable } from "./error-pages";
import { parsedForm } from "./form";
import { EventFormPage } from "./pages";
import type { QueuePreviewVars } from "./queue-preview";
import {
  eventSaveBaseline,
  isSaveBaseline,
  SAVE_BASELINE_FIELD,
  StaleSaveError,
} from "./save-baseline";
import { type EventRow, getEvent, NotFoundError, updateEvent } from "./store";
import {
  isKnownTimezone,
  parseHumanEventForm,
  utcToWall,
  ValidationError,
  wallToUtc,
} from "./validation";
import { dispatchWriteBack } from "./writeback";

export async function eventValues(row: EventRow): Promise<Record<string, unknown>> {
  // A validation refusal can retain a corrupt stored zone or instant. Keep the
  // bad zone visible for correction, but never format it or invent wall times.
  const knownTimezone = isKnownTimezone(row.timezone);
  return {
    [SAVE_BASELINE_FIELD]: await eventSaveBaseline(row),
    title: row.title,
    game: row.game ?? "",
    description: row.description ?? "",
    accessibility_notes: row.accessibilityNotes ?? "",
    // Wall text in the row's zone — what the moderator typed is what they see.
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
  // Hidden carriers: an untouched fold/gap wall time keeps the stored
  // instant. A nonfinite stored date has no hint; parse its replacement.
  const carriers = {
    startsAtUtc: Number.isFinite(existing.startsAt.getTime())
      ? existing.startsAt.toISOString()
      : undefined,
    endsAtUtc: Number.isFinite(existing.endsAt.getTime())
      ? existing.endsAt.toISOString()
      : undefined,
  };
  try {
    const input = parseHumanEventForm(values, carriers);
    const { row, writeBack, childWriteBacks } = await updateEvent(
      db,
      c.get("adminActor"),
      key,
      input,
      baseline,
    );
    if (writeBack) await dispatchWriteBack(c.env, writeBack, c.get("requestId"));
    for (const wb of childWriteBacks) await dispatchWriteBack(c.env, wb, c.get("requestId"));
    return c.redirect(
      `/admin/events/${row.eventKey}${row.status === "draft" ? "?saved=1" : ""}`,
      303,
    );
  } catch (err) {
    if (err instanceof NotFoundError) return eventNotFound(c);
    if (err instanceof StaleSaveError) {
      // The locked snapshot is carried by the error: a second read can fail
      // after refusal and must never replace the recoverable draft with 503.
      return refusedEventSave(c, err.current as EventRow, values, 409);
    }
    if (err instanceof ValidationError) {
      return eventDraft(c, existing, values, err.fields, 422);
    }
    throw err;
  }
}

// The reparse of a refused draft lacks the saved fold choices and seconds.
// Keep an ordering error only if the latest possible end (including the
// rest of its minute) is at or before the earliest possible start.
// Syntax and gap errors still apply.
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
    // Keep diagnostics for an unresolvable wall time.
    return true;
  }
}

function refusedEventSave(
  c: Context<QueuePreviewVars>,
  row: EventRow,
  values: Record<string, unknown>,
  status: 400 | 409,
) {
  let errors: Record<string, string> = {};
  try {
    parseHumanEventForm(values);
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    errors = { ...err.fields };
    const timezone =
      typeof values.timezone === "string" && values.timezone.trim()
        ? values.timezone.trim()
        : "Europe/London";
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
  c.status(status);
  return c.html(
    <EventFormPage
      mode="edit"
      row={row}
      values={values}
      errors={errors}
      rosterHiddenNotice
      saveRefused={status === 422 ? undefined : status === 409 ? "stale" : "unverified"}
    />,
  );
}
