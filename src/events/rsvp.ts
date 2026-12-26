import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db/index";
import { events, rsvps } from "../db/admin-schema";
import { RSVP_RATE_LIMIT, RSVP_STATUSES, type RsvpWriteStatus } from "../islands/contracts";
import { THROTTLE_COUNTER_RETENTION_MINUTES } from "../join/service";
import { enqueueEventSync } from "./sync";
import { lockWaitlist, promoteWaitlist, waitlistPosition } from "./waitlist";
import { retireAnonEventCaches } from "./anon-cache";
import { retireHomeGuestCache } from "../home-cache";
import type { Env } from "../env";
import type { EventStatus } from "../admin/validation";

export const isRsvpStatus = (v: unknown): v is RsvpWriteStatus =>
  (RSVP_STATUSES as readonly unknown[]).includes(v);

export type RsvpAnswer = {
  status: RsvpWriteStatus;
  syncedToDiscordAt: Date | null;
  waitlistPosition: number | null;
};
export type RsvpWriteResult =
  | {
      ok: true;
      created: boolean;
      answer: RsvpAnswer;
      mirrored: EventStatus | null;
      eventKey: string;
    }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "closed"; why: "draft" | "cancelled" | "past" | "paused" }
  | { ok: false; reason: "limited"; retryAfter: number };

export const RSVP_LOCK_TIMEOUT_MS = 5000;

/** Lock-timeout (55P03) whether raised directly or wrapped by drizzle. */
function isLockTimeout(err: unknown): boolean {
  const code = (err as { code?: unknown })?.code;
  if (code === "55P03") return true;
  const cause = (err as { cause?: unknown })?.cause as { code?: unknown } | undefined;
  return cause?.code === "55P03";
}

/**
 * Take one `pg_advisory_xact_lock` with a bound scoped to the take itself.
 * `set_config(..., true)` is transaction-local, so without the restore the
 * bound would leak onto every later lock wait in the transaction (event and
 * RSVP row `FOR UPDATE`, waitlist head rows a mirror-stamp writer can hold
 * until after the event ends). The chained `MATERIALIZED` CTEs force
 * evaluation order — read the prior value, set the bound, take the lock,
 * then restore — in a single statement, so the pinned single-execute
 * sequences stay one statement per take.
 */
async function takeBoundedAdvisoryLock(tx: Tx, key: string): Promise<void> {
  await tx.execute(
    sql`with rsvp_lock_prev as materialized (select current_setting('lock_timeout') as v), rsvp_lock_cfg as materialized (select set_config('lock_timeout', ${`${RSVP_LOCK_TIMEOUT_MS}ms`}, true) from rsvp_lock_prev), rsvp_lock_take as materialized (select pg_advisory_xact_lock(hashtext(${key})) from rsvp_lock_cfg) select set_config('lock_timeout', (select v from rsvp_lock_prev), true) from rsvp_lock_take`,
  );
}

function closedWhy(
  ev: { status: string; endsAt: Date; rsvpOpen: boolean },
  now: Date,
): "draft" | "cancelled" | "past" | "paused" | null {
  if (ev.status !== "published")
    return ev.status === "cancelled" ? "cancelled" : ev.status === "draft" ? "draft" : "past";
  if (ev.endsAt <= now) return "past";
  if (!ev.rsvpOpen) return "paused";
  return null;
}

async function readDbClock(tx: Tx, clock: () => Date, eventId: number): Promise<Date> {
  try {
    // This drizzle version only executes a select anchored on a table, so the
    // projection rides on the locked event row (which the caller verified
    // exists) rather than a bare `select clock_timestamp()`.
    const [row] = (await tx
      .select({ now: sql`clock_timestamp()` })
      .from(events)
      .where(eq(events.id, eventId))
      .limit(1)) as unknown as Array<{ now: unknown }>;
    const v = row?.now;
    const at = v instanceof Date ? v : v == null ? null : new Date(v as string | number);
    if (at && !Number.isNaN(at.getTime())) return at;
  } catch {}
  return clock();
}
export async function writeRsvp(
  db: Db,
  eventKey: string,
  userId: string,
  status: RsvpWriteStatus,
  clock: () => Date = () => new Date(),
): Promise<RsvpWriteResult> {
  let result: RsvpWriteResult;
  try {
    result = await db.transaction(async (tx) => {
      await takeBoundedAdvisoryLock(tx, `rsvp-write:${userId}`);
      const [ev] = await tx
        .select()
        .from(events)
        .where(eq(events.eventKey, eventKey))
        .for("update");
      if (!ev) return { ok: false, reason: "not_found" } as const;
      const [existing] = await tx
        .select()
        .from(rsvps)
        .where(and(eq(rsvps.eventId, ev.id), eq(rsvps.userId, userId)))
        .for("update");
      if (ev.status === "published" && ev.rsvpOpen) await lockWaitlist(tx, ev.id);
      await pruneThrottle(tx);
      const dbNow = await readDbClock(tx, clock, ev.id);
      const why = closedWhy(ev, dbNow);
      if (why) return { ok: false, reason: "closed", why } as const;
      // The page offers a seat holder no waitlist button, so a holder's `waitlisted`
      // comes from a page loaded before their promotion. It must not cost the seat.
      const holdsSeat = existing?.status === "going";
      const wantsSeat = status === "going" || status === "waitlisted";
      const settledStatus = !wantsSeat ? status : holdsSeat ? "going" : "waitlisted";
      const verdict = await chargeThrottle(tx, userId);
      if (verdict.limited)
        return { ok: false, reason: "limited", retryAfter: verdict.retryAfter } as const;
      if (settledStatus === "waitlisted" && existing && existing.status !== "waitlisted") {
        await tx.delete(rsvps).where(eq(rsvps.id, existing.id));
      }
      await tx
        .insert(rsvps)
        // Sibling stamps share the database clock: full-precision
        // clock_timestamp() for fresh FIFO keys (never transaction-start now()
        // or a skewed/millisecond Worker Date) beside the same post-lock
        // instant for the updated stamp.
        .values({
          eventId: ev.id,
          userId,
          status: settledStatus,
          syncedToDiscordAt: null,
          createdAt: sql`clock_timestamp()`,
          updatedAt: dbNow,
        })
        .onConflictDoUpdate({
          target: [rsvps.eventId, rsvps.userId],
          set: { status: settledStatus, syncedToDiscordAt: null, updatedAt: dbNow },
        });
      const releasesSeat = holdsSeat && settledStatus !== "going";
      if (releasesSeat || settledStatus === "waitlisted")
        await promoteWaitlist(tx, ev, () => dbNow);
      const [row] = await tx
        .select()
        .from(rsvps)
        .where(and(eq(rsvps.eventId, ev.id), eq(rsvps.userId, userId)));
      return {
        ok: true,
        created: !existing,
        answer: {
          status: row!.status as RsvpWriteStatus,
          syncedToDiscordAt: row!.syncedToDiscordAt,
          waitlistPosition:
            row!.status === "waitlisted" ? await waitlistPosition(tx, ev.id, userId) : null,
        },
        mirrored: "published",
        eventKey: ev.eventKey,
      } as const;
    });
  } catch (err) {
    if (!isLockTimeout(err)) throw err;
    result = { ok: false, reason: "limited", retryAfter: 1 } as const;
  }
  if (result.ok) {
    retireAnonEventCaches();
    await retireHomeGuestCache();
  }
  return result;
}

/** Quiet by design: no row, unknown event or cancelled event all answer the same. */
export async function withdrawRsvp(
  db: Db,
  eventKey: string,
  userId: string,
  clock: () => Date = () => new Date(),
): Promise<
  | { limited: false; deleted: boolean; status: EventStatus | null }
  | { limited: true; retryAfter: number }
> {
  let result:
    | { limited: false; deleted: boolean; status: EventStatus | null }
    | { limited: true; retryAfter: number };
  try {
    result = await db.transaction(async (tx) => {
      await takeBoundedAdvisoryLock(tx, `rsvp-write:${userId}`);
      const [ev] = await tx
        .select()
        .from(events)
        .where(eq(events.eventKey, eventKey))
        .for("update");
      if (!ev) return { limited: false, deleted: false, status: null } as const;
      await tx
        .select({ id: rsvps.id })
        .from(rsvps)
        .where(and(eq(rsvps.eventId, ev.id), eq(rsvps.userId, userId)))
        .for("update");
      if (ev.status === "published" && ev.rsvpOpen) await lockWaitlist(tx, ev.id);
      await pruneThrottle(tx);
      const dbNow = await readDbClock(tx, clock, ev.id);
      const verdict = await chargeThrottle(tx, userId);
      if (verdict.limited) return { limited: true, retryAfter: verdict.retryAfter } as const;
      const gone = await tx
        .delete(rsvps)
        .where(and(eq(rsvps.eventId, ev.id), eq(rsvps.userId, userId)))
        .returning({ id: rsvps.id });
      if (gone.length > 0) await promoteWaitlist(tx, ev, () => dbNow);
      const mirrorable = ev.status === "published" || ev.status === "cancelled";
      return {
        limited: false,
        deleted: gone.length > 0,
        status: gone.length > 0 && mirrorable ? (ev.status as EventStatus) : null,
      } as const;
    });
  } catch (err) {
    if (!isLockTimeout(err)) throw err;
    result = { limited: true, retryAfter: 1 } as const;
  }
  if (!result.limited && result.deleted) {
    retireAnonEventCaches();
    await retireHomeGuestCache();
  }
  return result;
}

export type Verdict = { limited: false } | { limited: true; retryAfter: number };

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

async function pruneThrottle(tx: Tx): Promise<void> {
  await tx.execute(
    sql`with candidates as (select id from web_throttle_hits where at < clock_timestamp() - make_interval(mins => ${THROTTLE_COUNTER_RETENTION_MINUTES}) order by id limit 1000 for update skip locked) delete from web_throttle_hits using candidates where web_throttle_hits.id = candidates.id`,
  );
}

async function chargeThrottle(tx: Tx, userId: string): Promise<Verdict> {
  const bucket = `rsvp-write:${userId}`;
  const { maxAttempts, decaySeconds } = RSVP_RATE_LIMIT;
  {
    await takeBoundedAdvisoryLock(tx, bucket);
    const rows = (await tx.execute(sql`
      select count(*)::int as n,
        coalesce(ceil(extract(epoch from (min(at) + make_interval(secs => ${decaySeconds}) - clock_timestamp()))), 1)::int as wait
      from web_throttle_hits where bucket = ${bucket} and at > clock_timestamp() - make_interval(secs => ${decaySeconds})`)) as unknown as {
      n: number;
      wait: number;
    }[];
    const r = rows[0];
    if (r && r.n >= maxAttempts) return { limited: true, retryAfter: Math.max(1, r.wait) } as const;
    await tx.execute(
      sql`insert into web_throttle_hits (bucket, at) values (${bucket}, clock_timestamp())`,
    );
    return { limited: false } as const;
  }
}

export async function dispatchRsvpSync(
  env: Env,
  eventKey: string,
  status: EventStatus | null,
  requestId?: string,
): Promise<void> {
  if (status) await enqueueEventSync(env, eventKey, status, requestId);
}
