import { events } from "../../src/db/admin-schema";
import type { Db } from "../../src/db/index";
import type { EventListRow } from "../../src/admin/store-event-reads";

export type SavedNightSeed = {
  eventKey: string;
  title: string;
  game?: string | null;
  status?: string;
  startsAt?: Date;
  endsAt?: Date;
  capacity?: number | null;
  rsvpOpen?: boolean;
  parentEventId?: number | null;
  recurrenceFrequency?: string | null;
};

export async function insertSavedNight(db: Db, night: SavedNightSeed) {
  const [row] = await db
    .insert(events)
    .values({
      eventKey: night.eventKey,
      title: night.title,
      game: night.game ?? null,
      status: night.status ?? "published",
      startsAt: night.startsAt ?? new Date("2026-11-01T20:00:00Z"),
      endsAt: night.endsAt ?? new Date("2026-11-01T22:00:00Z"),
      capacity: night.capacity ?? null,
      rsvpOpen: night.rsvpOpen ?? true,
      parentEventId: night.parentEventId ?? null,
      recurrenceFrequency: night.recurrenceFrequency ?? null,
    })
    .returning();
  return row!;
}

export function savedNightRow(
  eventKey: string,
  overrides: Partial<EventListRow> = {},
): EventListRow {
  return {
    id: 1,
    eventKey,
    title: `Friday social ${eventKey}`,
    game: null,
    description: null,
    startsAt: new Date("2026-11-01T18:00:00.000Z"),
    endsAt: new Date("2026-11-01T21:00:00.000Z"),
    timezone: "UTC",
    location: null,
    capacity: 8,
    status: "published",
    discordEventId: null,
    syncRevision: 1,
    syncedRevision: 1,
    discordSyncFailedAt: null,
    discordSyncFailureCode: null,
    agentGrantId: null,
    proofMarker: null,
    agentVersion: 1,
    createdBy: null,
    rsvpOpen: true,
    recurrenceFrequency: null,
    recurrenceCount: null,
    recurrenceEndsOn: null,
    parentEventId: null,
    recurrenceIndex: null,
    createdAt: new Date("2026-10-01T00:00:00.000Z"),
    updatedAt: new Date("2026-10-01T00:00:00.000Z"),
    icsSequence: 0n,
    goingCount: 3,
    ...overrides,
  };
}

export function titleCellFor(html: string, eventKey: string): string {
  const cell = html.match(
    new RegExp(`<td>\\s*<a href="/admin/events/${eventKey}">[\\s\\S]*?</td>`),
  );
  if (!cell) throw new Error(`No Title cell found for ${eventKey}`);
  return cell[0];
}

export function searchFieldText(html: string): string {
  const field = html.match(/<div class="field">[\s\S]*?name="q"[\s\S]*?<\/div>/);
  if (!field) throw new Error("No search field block found");
  const source = field[0];
  let stripped = "";
  let i = 0;
  while (i < source.length) {
    if (source[i] === "<") {
      const close = source.indexOf(">", i + 1);
      if (close !== -1) {
        stripped += " ";
        i = close + 1;
        continue;
      }
      stripped += "<";
      i += 1;
      continue;
    }
    const next = source.indexOf("<", i);
    if (next === -1) {
      stripped += source.slice(i);
      break;
    }
    stripped += source.slice(i, next);
    i = next;
  }
  return stripped.replace(/\s+/g, " ").trim();
}

export function searchInputTag(html: string): string {
  const tag = html.match(/<input[^>]*id="q"[^>]*>/);
  if (!tag) throw new Error("No #q input found");
  return tag[0];
}

export function searchFormTag(html: string): string {
  const form = html.match(/<form[^>]*>[\s\S]*?name="q"/);
  if (!form) throw new Error("No search form found");
  return form[0].slice(0, form[0].indexOf(">") + 1);
}

export function pageHref(html: string, rel: "next" | "prev"): string | undefined {
  return html.match(new RegExp(`rel="${rel}" href="([^"]+)"`))?.[1]?.replaceAll("&amp;", "&");
}
