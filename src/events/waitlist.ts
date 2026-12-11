import { and, asc, count, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../db/index";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { keyedMemberRead } from "../member-reads";
import { rsvps, type Event } from "../db/admin-schema";

type SeatWriter = Pick<PgDatabase<PgQueryResultHKT>, "select" | "update">;

export const CAPACITY_BELOW_GOING =
  "Capacity cannot be lower than the number of members already going.";

export async function goingCount(tx: Pick<SeatWriter, "select">, eventId: number): Promise<number> {
  const [tally] = await tx
    .select({ n: count() })
    .from(rsvps)
    .where(and(eq(rsvps.eventId, eventId), eq(rsvps.status, "going")));
  return Number(tally?.n ?? 0);
}

/** One statement/snapshot; rank in Postgres so sub-millisecond FIFO keys stay exact.
 * Batch the collection read rather than adding a query for each of its 100 rows. */
export async function waitlistPositions(
  db: Pick<Db, "execute">,
  eventIds: number[],
  userId: string,
): Promise<Map<number, number>> {
  if (eventIds.length === 0) return new Map();
  const rows = (await keyedMemberRead(() =>
    db.execute(sql`
    select event_id, user_id, position from (
      select event_id, user_id, row_number() over (partition by event_id order by created_at, coalesce(legacy_id, id), id)::int as position
      from rsvps where event_id in (${sql.join(
        eventIds.map((id) => sql`${id}`),
        sql`, `,
      )}) and status = 'waitlisted'
    ) line where user_id = ${userId}`),
  )) as unknown as { event_id: number; user_id: string; position: number }[];
  return new Map(rows.map((row) => [row.event_id, row.position]));
}

export async function waitlistPosition(
  db: Pick<Db, "execute">,
  eventId: number,
  userId: string,
): Promise<number | null> {
  return (await waitlistPositions(db, [eventId], userId)).get(eventId) ?? null;
}

export async function lockWaitlist(tx: Pick<SeatWriter, "select">, eventId: number): Promise<void> {
  await tx
    .select({ id: rsvps.id })
    .from(rsvps)
    .where(and(eq(rsvps.eventId, eventId), eq(rsvps.status, "waitlisted")))
    .orderBy(asc(rsvps.createdAt), sql`coalesce(${rsvps.legacyId}, ${rsvps.id})`, asc(rsvps.id))
    .for("update");
}

export async function promoteWaitlist(
  tx: SeatWriter,
  ev: Event,
  clock: () => Date = () => new Date(),
): Promise<void> {
  if (ev.status !== "published" || !ev.rsvpOpen || ev.endsAt <= clock()) return;
  const free = ev.capacity === null ? null : ev.capacity - (await goingCount(tx, ev.id));
  if (free !== null && free <= 0) return;
  const query = tx
    .select({ id: rsvps.id })
    .from(rsvps)
    .where(and(eq(rsvps.eventId, ev.id), eq(rsvps.status, "waitlisted")))
    .orderBy(asc(rsvps.createdAt), sql`coalesce(${rsvps.legacyId}, ${rsvps.id})`, asc(rsvps.id))
    .for("update")
    .$dynamic();
  const heads = await (free === null ? query : query.limit(free));
  const now = clock();
  if (heads.length === 0 || ev.endsAt <= now) return;
  await tx
    .update(rsvps)
    .set({ status: "going", syncedToDiscordAt: null, updatedAt: now })
    .where(
      inArray(
        rsvps.id,
        heads.map((head) => head.id),
      ),
    );
}
