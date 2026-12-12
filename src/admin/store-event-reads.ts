import {
  and,
  asc,
  count,
  desc,
  eq,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { EVENT_PAGE_SIZE, parseEventListQuery, type EventListParams } from "./event-list";
import { escapeLikeTerm } from "../islands/contracts";
import type { Db } from "../db/index";
import { nonSensitiveRead } from "../member-reads";
import { events, rsvps } from "../db/admin-schema";
import type { EventRow } from "./store-event-writes";
import { boundInventoryRead } from "./store-shared";

export type EventListRow = EventRow & { goingCount: number };

export async function listEvents(db: Db, params: EventListParams): Promise<EventListRow[]> {
  const opts = parseEventListQuery(params);
  return db.transaction(async (tx) => {
    await nonSensitiveRead("timeouts", () => boundInventoryRead(tx));
    const conds: (SQL | undefined)[] = [];
    if (opts.q) {
      const pattern = `%${escapeLikeTerm(opts.q)}%`;
      conds.push(or(ilike(events.title, pattern), ilike(events.game, pattern)));
    }
    if (opts.status === "past")
      conds.push(
        or(
          eq(events.status, "past"),
          and(eq(events.status, "published"), lt(events.endsAt, new Date())),
        ),
      );
    else if (opts.status) conds.push(eq(events.status, opts.status));
    if (opts.rsvp_open !== "") conds.push(eq(events.rsvpOpen, opts.rsvp_open === "1"));
    if (opts.series === "parent")
      conds.push(and(isNull(events.parentEventId), isNotNull(events.recurrenceFrequency)));
    if (opts.series === "child") conds.push(isNotNull(events.parentEventId));
    if (opts.series === "standalone")
      conds.push(and(isNull(events.parentEventId), isNull(events.recurrenceFrequency)));
    if (opts.fill === "unlimited") conds.push(isNull(events.capacity));
    if (opts.fill === "full" || opts.fill === "has_seats") {
      const going = tx
        .select({ count: sql<number>`count(*)` })
        .from(rsvps)
        .where(and(eq(rsvps.eventId, events.id), eq(rsvps.status, "going")));
      conds.push(isNotNull(events.capacity));
      conds.push(
        opts.fill === "full"
          ? sql`(${going}) >= ${events.capacity}`
          : sql`(${going}) < ${events.capacity}`,
      );
    }
    const column =
      opts.sort === "title"
        ? events.title
        : opts.sort === "status"
          ? events.status
          : events.startsAt;
    const order = opts.order === "asc" ? asc(column) : desc(column);
    const rows = await nonSensitiveRead("events", () =>
      tx
        .select()
        .from(events)
        .where(and(...conds))
        .orderBy(order, asc(events.id))
        .limit(EVENT_PAGE_SIZE + 1)
        .offset((opts.page - 1) * EVENT_PAGE_SIZE),
    );
    if (rows.length === 0) return [];
    const counts = await nonSensitiveRead("going-counts", () =>
      tx
        .select({ eventId: rsvps.eventId, n: count() })
        .from(rsvps)
        .where(
          and(
            inArray(
              rsvps.eventId,
              rows.map((r) => r.id),
            ),
            eq(rsvps.status, "going"),
          ),
        )
        .groupBy(rsvps.eventId),
    );
    const by = new Map(counts.map((c) => [c.eventId, Number(c.n)]));
    return rows.map((r) => ({ ...r, goingCount: by.get(r.id) ?? 0 }));
  });
}

export async function getEvent(db: Db, eventKey: string): Promise<EventRow | null> {
  const [row] = await nonSensitiveRead("events", () =>
    db.select().from(events).where(eq(events.eventKey, eventKey)),
  );
  return row ?? null;
}
