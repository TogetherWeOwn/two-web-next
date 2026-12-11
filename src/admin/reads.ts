import { and, asc, count, desc, eq, gte, ilike, or, sql, type SQL } from "drizzle-orm";
import {
  ACTIVITY_LOG_PAGE_SIZE,
  JOIN_ATTEMPT_PAGE_SIZE,
  ROSTER_PAGE_SIZE,
  parseActivityLogQuery,
  parseJoinAttemptsQuery,
  type RosterQuery,
} from "./table-list";
import { escapeLikeTerm } from "../islands/contracts";
import type { Db } from "../db/index";
import { rankedRosterPrefix } from "../db/roster-statement";
import { activityLog, events, rsvps } from "../db/admin-schema";
import { joinAttempts, users } from "../db/schema";
import { JOIN_ATTEMPT_RETENTION_DAYS } from "../jobs/constants";
import { declareMemberResult, keyedMemberRead, nonSensitiveRead } from "../member-reads";
import { boundInventoryRead } from "./store-shared";

export const JOIN_RETENTION_DAYS = JOIN_ATTEMPT_RETENTION_DAYS;

export type RosterEntry = {
  userId: string;
  username: string | null;
  status: string;
  answeredAt: Date;
  waitlistPosition?: number | null;
};

export async function listRoster(
  db: Db,
  eventKey: string,
  query: RosterQuery = { q: "", status: "", sort: "answered", order: "desc", page: 1 },
): Promise<{ rows: RosterEntry[]; total: number }> {
  const page = Number.isSafeInteger(query.page) && query.page > 0 ? query.page : 1;
  const search: SQL | undefined = query.q
    ? ilike(users.username, `%${escapeLikeTerm(query.q)}%`)
    : undefined;
  const facet: SQL | undefined = query.status ? eq(rsvps.status, query.status) : undefined;
  const conds = facet
    ? search
      ? and(eq(events.eventKey, eventKey), facet, search)
      : and(eq(events.eventKey, eventKey), facet)
    : search
      ? and(eq(events.eventKey, eventKey), search)
      : eq(events.eventKey, eventKey);
  const countRows = await nonSensitiveRead("roster-count", () => {
    const counted = db
      .select({ n: count() })
      .from(rsvps)
      .innerJoin(events, eq(events.id, rsvps.eventId));
    return search
      ? counted.leftJoin(users, eq(users.id, rsvps.userId)).where(conds)
      : counted.where(conds);
  });
  // Rank the whole event before any member/facet/page predicate so positions
  // stay global: searching, filtering, or paging never renumbers the queue.
  // The FIFO key matches the promotion path (created_at, coalesced legacy
  // key, native id), keeping sub-millisecond ties exact in Postgres.
  const filters: SQL[] = [];
  if (query.status) filters.push(sql`line.status = ${query.status}`);
  if (query.q) filters.push(sql`users.username ilike ${`%${escapeLikeTerm(query.q)}%`}`);
  const direction = query.order === "asc" ? sql`asc` : sql`desc`;
  const column =
    query.sort === "waitlist"
      ? sql`line.position`
      : query.sort === "status"
        ? sql`line.status`
        : sql`line.updated_at`;
  const ranked = (await keyedMemberRead(() =>
    db.execute(sql`
      ${sql.raw(rankedRosterPrefix)} ${eventKey}
      ) line left join users on users.id = line.user_id
      ${filters.length ? sql`where ${sql.join(filters, sql` and `)}` : sql``}
      order by ${column} ${direction} ${query.sort === "waitlist" ? sql`nulls last,` : sql`,`} line.user_id asc
      limit 100 offset ${(page - 1) * ROSTER_PAGE_SIZE}`),
  )) as unknown as {
    user_id: string;
    username: string | null;
    status: string;
    updated_at: Date | string;
    position: number | null;
  }[];
  const rows = ranked.map((r) => ({
    userId: r.user_id,
    username: r.username,
    status: r.status,
    answeredAt: new Date(r.updated_at),
    waitlistPosition: r.position,
  }));
  return { rows, total: Number(countRows[0]?.n ?? 0) };
}

export type JoinAttemptRow = Pick<
  typeof joinAttempts.$inferSelect,
  "id" | "outcome" | "source" | "requestId" | "discordId" | "createdAt"
>;
const attemptColumns = {
  id: joinAttempts.id,
  outcome: joinAttempts.outcome,
  source: joinAttempts.source,
  requestId: joinAttempts.requestId,
  discordId: joinAttempts.discordId,
  createdAt: joinAttempts.createdAt,
};

export async function listJoinAttempts(
  db: Db,
  opts: { outcome?: string; q?: string; page?: number; now?: Date },
): Promise<JoinAttemptRow[]> {
  const { page } = parseJoinAttemptsQuery({ page: String(opts.page ?? 1) });
  const since = windowStart(opts.now);
  const conds = [gte(joinAttempts.createdAt, since)];
  if (opts.outcome) conds.push(eq(joinAttempts.outcome, opts.outcome));
  if (opts.q)
    conds.push(or(eq(joinAttempts.discordId, opts.q), eq(joinAttempts.requestId, opts.q))!);
  return keyedMemberRead(() =>
    db
      .select(attemptColumns)
      .from(joinAttempts)
      .where(and(...conds))
      .orderBy(desc(joinAttempts.createdAt), desc(joinAttempts.id))
      .limit(JOIN_ATTEMPT_PAGE_SIZE + 1)
      .offset((page - 1) * JOIN_ATTEMPT_PAGE_SIZE),
  );
}

export async function getJoinAttempt(db: Db, id: number, now?: Date) {
  const [attempt] = await keyedMemberRead(() =>
    db
      .select(attemptColumns)
      .from(joinAttempts)
      .where(and(eq(joinAttempts.id, id), gte(joinAttempts.createdAt, windowStart(now))))
      .limit(1),
  );
  return attempt ? { attempt, memberId: attempt.discordId } : null;
}

function windowStart(now: Date = new Date()): Date {
  return new Date(now.getTime() - JOIN_RETENTION_DAYS * 86_400_000);
}

/** JoinFunnelStats: per-outcome counts over the retention window. Outcomes only, no member data.
 * `Pick<Db, "select">` so the dashboard wrapper can run it inside a bounded transaction. */
export async function joinFunnelStats(
  db: Pick<Db, "select">,
  now?: Date,
): Promise<Record<string, number>> {
  const rows = await nonSensitiveRead("join-funnel", () =>
    db
      .select({ outcome: joinAttempts.outcome, n: count() })
      .from(joinAttempts)
      .where(gte(joinAttempts.createdAt, windowStart(now)))
      .groupBy(joinAttempts.outcome),
  );
  const out: Record<string, number> = {};
  for (const r of rows.sort((a, b) => a.outcome.localeCompare(b.outcome)))
    out[r.outcome] = Number(r.n);
  return out;
}

export type ActivityLogViewerRow = Pick<
  typeof activityLog.$inferSelect,
  "id" | "description" | "subjectType" | "subjectId" | "causerId" | "event" | "createdAt"
>;
const activityLogColumns = {
  id: activityLog.id,
  description: activityLog.description,
  subjectType: activityLog.subjectType,
  subjectId: activityLog.subjectId,
  causerId: activityLog.causerId,
  event: activityLog.event,
  createdAt: activityLog.createdAt,
};

export async function listActivityLog(
  db: Db,
  opts: { subject?: string; causer?: string; page?: number },
): Promise<ActivityLogViewerRow[]> {
  const parsed = parseActivityLogQuery({
    subject: opts.subject,
    causer: opts.causer,
    page: String(opts.page ?? 1),
  });
  // One transaction behind the shared transaction-local lock/statement
  // bound, so a stalled table cancels server-side and the caller refuses
  // only after the transaction settles. Causers are declared from the
  // retrieved rows after the transaction commits, never from a refusal.
  const rows = await db.transaction(async (tx) => {
    await nonSensitiveRead("timeouts", () => boundInventoryRead(tx));
    const conds: SQL[] = [];
    if (parsed.subject) {
      const term = `%${escapeLikeTerm(parsed.subject)}%`;
      conds.push(
        or(
          ilike(activityLog.subjectType, term),
          ilike(activityLog.subjectId, term),
          ilike(activityLog.description, term),
        )!,
      );
    }
    if (parsed.causer)
      conds.push(ilike(activityLog.causerId, `%${escapeLikeTerm(parsed.causer)}%`));
    return nonSensitiveRead("activity-log", () =>
      tx
        .select(activityLogColumns)
        .from(activityLog)
        .where(and(...conds))
        .orderBy(desc(activityLog.createdAt), desc(activityLog.id))
        .limit(ACTIVITY_LOG_PAGE_SIZE + 1)
        .offset((parsed.page - 1) * ACTIVITY_LOG_PAGE_SIZE),
    );
  });
  declareMemberResult(
    rows.flatMap((r) =>
      r.causerId !== null && /^\d{10,25}$/.test(r.causerId) ? [r.causerId] : [],
    ),
  );
  return rows;
}
