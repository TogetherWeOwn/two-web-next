import { isPublicJoinUrl } from "../events/public-join-url";
import { exceedsCodePointLimit } from "../http/length-limit";
import { DEFAULT_EVENT_TIMEZONE } from "./event-timezone";
import {
  containsControlCharacters,
  fail,
  str,
  ValidationError,
  type FieldErrors,
} from "./validation-shared";
import {
  isKnownTimezone,
  parseWall,
  utcToWall,
  wallString,
  wallToUtc,
} from "./validation-wall-time";

export type EventFormInput = {
  title: string;
  game: string | null;
  description: string | null;
  accessibilityNotes?: string | null;
  startsAtUtc: Date;
  endsAtUtc: Date;
  timezone: string;
  location: string | null;
  organizer_name?: string | null;
  join_url?: string | null;
  join_instructions?: string | null;
  capacity: number | null;
};

type EventTimeCarriers = { startsAtUtc?: string; endsAtUtc?: string };

/** Preserve the raw text contract used by moderator API and locked PATCH defaults. */
export function parseEventForm(
  data: Record<string, unknown>,
  carriers?: EventTimeCarriers,
): EventFormInput {
  return parseEventInput(data, carriers, false);
}

/** Human editors count and store logical line breaks, not native POST CRLF bytes. */
export function parseHumanEventForm(
  data: Record<string, unknown>,
  carriers?: EventTimeCarriers,
): EventFormInput {
  return parseEventInput(data, carriers, true);
}

function parseEventInput(
  data: Record<string, unknown>,
  carriers: EventTimeCarriers | undefined,
  humanEditor: boolean,
): EventFormInput {
  const text = (value: unknown) =>
    str(humanEditor && typeof value === "string" ? value.replace(/\r\n?/g, "\n") : value);
  const fields: FieldErrors = {};
  if (data.event_key !== undefined || data.eventKey !== undefined) {
    fields.event_key = "The event key is assigned when the event is created and cannot be changed.";
  }
  const title = text(data.title);
  if (!title) fields.title = "Give the event a title.";
  else if (exceedsCodePointLimit(title, 100)) fields.title = "Keep the title to 100 characters.";
  for (const field of [
    "game",
    "description",
    "accessibility_notes",
    "location",
    "organizer_name",
    "join_url",
    "join_instructions",
    "timezone",
  ] as const) {
    const raw = data[field];
    if (raw !== undefined && raw !== null && typeof raw !== "string") {
      fields[field] = `The ${field} must be text.`;
    }
  }
  const game = text(data.game);
  if (game && exceedsCodePointLimit(game, 100)) fields.game = "Keep the game to 100 characters.";
  const description = text(data.description);
  if (description && exceedsCodePointLimit(description, 1000))
    fields.description = "Keep the description to 1000 characters.";
  const accessibilityNotes = text(data.accessibility_notes);
  if (accessibilityNotes && exceedsCodePointLimit(accessibilityNotes, 1000))
    fields.accessibility_notes = "Keep accessibility notes to 1000 characters.";
  const timezone = str(data.timezone) ?? DEFAULT_EVENT_TIMEZONE;
  if (!isKnownTimezone(timezone)) fields.timezone = `Unknown timezone: ${timezone}.`;
  const location = text(data.location);
  if (location && exceedsCodePointLimit(location, 255))
    fields.location = "Keep the location to 255 characters.";
  const organizerName = text(data.organizer_name);
  if (organizerName && exceedsCodePointLimit(organizerName, 500))
    fields.organizer_name = "Keep the organizer name to 500 characters.";
  const joinUrl = str(data.join_url);
  if (joinUrl && exceedsCodePointLimit(joinUrl, 2048))
    fields.join_url = "Keep the public joining link to 2048 characters.";
  else if (joinUrl && !isPublicJoinUrl(joinUrl))
    fields.join_url = "Enter a valid public HTTP or HTTPS link without sign-in credentials.";
  const joinInstructions = text(data.join_instructions);
  if (joinInstructions && exceedsCodePointLimit(joinInstructions, 5000))
    fields.join_instructions = "Keep joining instructions to 5000 characters.";
  // Check the submitted text, not its trimmed value: trim removes BOM.
  for (const field of [
    "title",
    "game",
    "description",
    "accessibility_notes",
    "location",
    "organizer_name",
    "join_url",
    "join_instructions",
  ] as const) {
    const raw = data[field];
    if (typeof raw === "string" && containsControlCharacters(raw)) {
      fields[field] = "Remove control or invisible characters.";
    }
  }

  let capacity: number | null = null;
  const capRaw = typeof data.capacity === "number" ? String(data.capacity) : str(data.capacity);
  const capError = "Capacity is a headcount from 1 to 2147483647, or empty for unlimited.";
  if (
    data.capacity != null &&
    typeof data.capacity !== "string" &&
    typeof data.capacity !== "number"
  ) {
    fields.capacity = capError;
  } else if (capRaw !== null) {
    const value = Number(capRaw);
    if (!/^\d+$/.test(capRaw) || !Number.isInteger(value) || value < 1 || value > 2_147_483_647)
      fields.capacity = capError;
    else capacity = value;
  }

  const startsRaw = str(data.starts_at);
  const endsRaw = str(data.ends_at);
  if (!startsRaw) fields.starts_at = "When does it start?";
  if (!endsRaw) fields.ends_at = "When does it end?";

  let startsAtUtc: Date | null = null;
  let endsAtUtc: Date | null = null;
  if (!fields.timezone) {
    for (const [raw, carrier, field] of [
      [startsRaw, carriers?.startsAtUtc, "starts_at"],
      [endsRaw, carriers?.endsAtUtc, "ends_at"],
    ] as const) {
      if (!raw) continue;
      try {
        const instant = preservedOrParsed(raw, carrier, timezone);
        if (field === "starts_at") startsAtUtc = instant;
        else endsAtUtc = instant;
      } catch (e) {
        if (!(e instanceof ValidationError)) throw e;
        for (const [name, message] of Object.entries(e.fields)) {
          fields[name === "wall" ? field : name] = message;
        }
      }
    }
    if (startsAtUtc && endsAtUtc && endsAtUtc <= startsAtUtc)
      fields.ends_at = "The end is after the start.";
  }
  if (Object.keys(fields).length > 0) fail(fields);
  return {
    title: title!,
    game,
    description,
    accessibilityNotes,
    startsAtUtc: startsAtUtc!,
    endsAtUtc: endsAtUtc!,
    timezone,
    location,
    organizer_name: organizerName,
    join_url: joinUrl,
    join_instructions: joinInstructions,
    capacity,
  };
}

function preservedOrParsed(wall: string, carrier: string | undefined, timezone: string): Date {
  if (carrier) {
    const captured = new Date(carrier);
    if (!Number.isNaN(captured.getTime())) {
      const submitted = parseWall(wall);
      if (submitted && wallString(submitted) === utcToWall(captured, timezone)) return captured;
    }
  }
  return wallToUtc(wall, timezone);
}
