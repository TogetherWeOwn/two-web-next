import { and, eq, inArray } from "drizzle-orm";
import { events, rsvps } from "../db/admin-schema";
import type { Db } from "../db/index";
import { isRsvpStatus } from "../islands/contracts";
import { keyedMemberRead } from "../member-reads";

export const MEMBER_HOME_RSVP_MAX_EVENTS = 50;

const DISCORD_ID = /^\d{10,25}$/;

export type MemberHomeRsvp = { status: string; syncedToDiscordAt: Date | null };

export async function getMemberHomeRsvps(
  db: Db,
  viewerId: string | null | undefined,
  eventKeys: readonly string[],
): Promise<Map<string, MemberHomeRsvp>> {
  const answers = new Map<string, MemberHomeRsvp>();
  if (typeof viewerId !== "string" || !DISCORD_ID.test(viewerId)) return answers;
  const keys = [
    ...new Set(eventKeys.filter((key) => typeof key === "string" && key.length > 0)),
  ].slice(0, MEMBER_HOME_RSVP_MAX_EVENTS);
  if (keys.length === 0) return answers;
  const rows = await keyedMemberRead(() =>
    db
      .select({
        userId: rsvps.userId,
        eventKey: events.eventKey,
        status: rsvps.status,
        syncedToDiscordAt: rsvps.syncedToDiscordAt,
      })
      .from(rsvps)
      .innerJoin(events, eq(rsvps.eventId, events.id))
      .where(and(eq(rsvps.userId, viewerId), inArray(events.eventKey, keys))),
  );
  const requestedKeys = new Set(keys);
  for (const row of rows) {
    if (row.userId !== viewerId || !requestedKeys.has(row.eventKey) || !isRsvpStatus(row.status))
      continue;
    answers.set(row.eventKey, { status: row.status, syncedToDiscordAt: row.syncedToDiscordAt });
  }
  return answers;
}
