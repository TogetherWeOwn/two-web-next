import { sql } from "drizzle-orm";
import { exceptionClass } from "../alerts";
import type { Db } from "../db/index";
import { abortableQuery, keyedMemberRead } from "../member-reads";
import { memberReadDb } from "../db/member-reads";
import { safeRequestId } from "../request-log";
import { MEMBER_MILESTONES_CAP, MEMBER_STATS_BUDGET_MS } from "./stats-limits";

export type Milestone = { type: string; occurredAt: Date; detail: string | null };
export type MemberStats = {
  joinedAt: Date | null;
  tenureDays: number | null;
  rankKey: string | null;
  isCurrentMember: boolean;
  milestones: Milestone[];
  milestonesTruncated: boolean;
  voiceSeeding?: {
    roomsSparked: number | null;
    streakDays: number | null;
    isFoundingRegular: boolean;
  };
  /** Membership read failed: no fact on this object is valid; render unavailable. */
  membershipUnavailable?: boolean;
  /** Milestones read failed: membership facts are valid; milestones read as unavailable. */
  milestonesUnavailable?: boolean;
};
type VoiceSeedingReader = (
  db: Pick<Db, "execute">,
  id: string,
  signal: AbortSignal,
  requestId: unknown,
) => Promise<Pick<MemberStats, "voiceSeeding">>;
export type MemberStatsSource = (id: string, signal: AbortSignal) => Promise<MemberStats | null>;
// Re-exported from the import-clean limits module so server and test imports
// of stats.ts keep working; the Kit twin imports the cap from there directly.
export { MEMBER_MILESTONES_CAP, MEMBER_STATS_BUDGET_MS };

export function visibleProfileStats(
  stats: MemberStats | null,
  leaderboardOptOut?: boolean,
): MemberStats | null {
  // A Web opt-out takes effect while the bot's copy may still be stale.
  if (!leaderboardOptOut || !stats?.voiceSeeding) return stats;
  const { voiceSeeding: _voiceSeeding, ...visible } = stats;
  return visible;
}

// Membership unknown: every fact reads null and the twins render the
// unavailable state instead of the stats grid. isCurrentMember is a
// placeholder the renderers never read on this path, so it invents nothing.
const statsUnavailable = (): MemberStats => ({
  joinedAt: null,
  tenureDays: null,
  rankKey: null,
  isCurrentMember: false,
  milestones: [],
  milestonesTruncated: false,
  membershipUnavailable: true,
});

const STATS_UNAVAILABLE_MESSAGE = "Member stats unavailable; showing the unavailable state.";
const MILESTONES_UNAVAILABLE_MESSAGE = "Member milestones unavailable; keeping membership facts.";

// Class-only warn shared by the stats legs: the exception class tells slow
// from down from broken, `aborted` tells a budget-trip settle from a live
// failure, and the validated request_id joins Hono-served lines to
// `http.request` (Kit callers have no request ID and omit it). Never a driver
// message (it can carry a connection string) or a member id.
export const warnStatsUnavailable = (
  message: string,
  err: unknown,
  aborted: boolean,
  requestId: unknown,
): void => {
  const validated = safeRequestId(requestId);
  console.warn(message, {
    exception: exceptionClass(err),
    aborted,
    ...(validated !== undefined ? { request_id: validated } : {}),
  });
};

// One budget for connection setup and all stats reads, not one per query.
// The budget aborts; the source decides: expiry trips the signal and the
// source settles its timeout outcome (partial facts or unavailable), so no
// race can discard a membership the source already holds. Sources must settle
// promptly after abort — the readers below do via abortableQuery.
export async function memberStatsWithBudget(
  source: MemberStatsSource,
  id: string,
  requestId?: unknown,
): Promise<MemberStats | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MEMBER_STATS_BUDGET_MS);
  try {
    return await source(id, controller.signal);
  } catch (err) {
    warnStatsUnavailable(STATS_UNAVAILABLE_MESSAGE, err, controller.signal.aborted, requestId);
    return statsUnavailable();
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

// Only a dedicated stats client belongs here: force-closing it on expiry
// cancels in-flight SQL and connection attempts without touching the audit DB.
export async function readOwnedMemberStats(
  db: Pick<Db, "execute" | "$client">,
  id: string,
  signal: AbortSignal,
  requestId?: unknown,
  readVoiceSeeding?: VoiceSeedingReader,
): Promise<MemberStats | null> {
  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= db.$client.end({ timeout: 0 }).catch(() => {});
  };
  signal.addEventListener("abort", close, { once: true });
  try {
    signal.throwIfAborted();
    return await readStatsWithinBudget(db, id, signal, requestId, readVoiceSeeding, true);
  } finally {
    signal.removeEventListener("abort", close);
    close();
    await closing;
  }
}

const stringOrNull = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;
const dateOrNull = (value: unknown): Date | null => {
  if (!(value instanceof Date) && (typeof value !== "string" || value === "")) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
};
export const daysOrNull = (value: unknown): number | null => {
  if (typeof value !== "number" && (typeof value !== "string" || value.trim() === "")) return null;
  const days = Number(value);
  return Number.isSafeInteger(days) && days >= 0 ? days : null;
};

async function readMemberMilestones(
  connection: Pick<Db, "execute">,
  id: string,
  signal: AbortSignal,
  requestId: unknown,
  owned: boolean,
): Promise<Pick<MemberStats, "milestones" | "milestonesTruncated" | "milestonesUnavailable">> {
  try {
    // The 101st row distinguishes a capped display from the full list.
    const query = () =>
      connection.execute(sql`
          select member_id, milestone, occurred_at, detail from web_v1.member_milestones
          where member_id = ${id} order by occurred_at desc, milestone asc, detail asc nulls last
          limit ${sql.raw(String(MEMBER_MILESTONES_CAP + 1))}
        `);
    // The audited permit itself settles on abort for reads we can cancel.
    const rows = await (owned
      ? keyedMemberRead(query, signal)
      : abortableQuery(signal, keyedMemberRead(query)));
    signal.throwIfAborted();
    const truncated = rows.length > MEMBER_MILESTONES_CAP;
    const capped = truncated ? rows.slice(0, MEMBER_MILESTONES_CAP) : rows;
    return {
      milestonesTruncated: truncated,
      milestones: capped.flatMap((row) => {
        const occurredAt = dateOrNull(row.occurred_at);
        return occurredAt
          ? [
              {
                type: stringOrNull(row.milestone) ?? "Milestone",
                occurredAt,
                detail: stringOrNull(row.detail),
              },
            ]
          : [];
      }),
    };
  } catch (err) {
    // Keep membership facts on any optional read failure, including a budget trip.
    warnStatsUnavailable(MILESTONES_UNAVAILABLE_MESSAGE, err, signal.aborted, requestId);
    return { milestones: [], milestonesTruncated: false, milestonesUnavailable: true };
  }
}

// Bot-owned views are optional. Never include an exception message in logs:
// database errors can carry connection strings or member data.
export async function readMemberStats(
  db: Pick<Db, "execute"> | null,
  id: string,
  signal?: AbortSignal,
  requestId?: unknown,
  readVoiceSeeding?: VoiceSeedingReader,
): Promise<MemberStats | null> {
  if (!db) return null;
  const read = (memberId: string, budget: AbortSignal) =>
    readStatsWithinBudget(db, memberId, budget, requestId, readVoiceSeeding, false);
  return signal ? read(id, signal) : memberStatsWithBudget(read, id, requestId);
}

async function readStatsWithinBudget(
  db: Pick<Db, "execute">,
  id: string,
  signal: AbortSignal,
  requestId: unknown,
  readVoiceSeeding: VoiceSeedingReader | undefined,
  owned: boolean,
): Promise<MemberStats | null> {
  const connection = memberReadDb(db as Db);
  try {
    signal.throwIfAborted();
    const members = await abortableQuery(
      signal,
      keyedMemberRead(() =>
        connection.execute(sql`
      select member_id, joined_at, tenure_days, rank_key, is_current_member
      from web_v1.members where member_id = ${id} limit 1
    `),
      ),
    );
    signal.throwIfAborted();
    const member = members[0];
    if (!member) return null;
    const membership = {
      joinedAt: dateOrNull(member.joined_at),
      tenureDays: daysOrNull(member.tenure_days),
      rankKey: stringOrNull(member.rank_key),
      isCurrentMember: member.is_current_member !== false,
    };
    signal.throwIfAborted();
    const milestonesRead = readMemberMilestones(connection, id, signal, requestId, owned);
    if (owned && readVoiceSeeding) {
      // Start both reads on the dedicated client. The driver can pipeline
      // them with separate protocol Syncs, so one failure preserves the other
      // result. Only this owned client is closed if the budget expires.
      const seedingRead = Promise.resolve().then(() =>
        readVoiceSeeding(connection, id, signal, requestId),
      );
      const [milestones, seeding] = await Promise.allSettled([milestonesRead, seedingRead]);
      if (milestones.status === "rejected") throw milestones.reason;
      if (seeding.status === "rejected") throw seeding.reason;
      return { ...membership, ...milestones.value, ...seeding.value };
    }
    const milestones = await milestonesRead;
    const seeding =
      readVoiceSeeding && !signal.aborted
        ? await readVoiceSeeding(connection, id, signal, requestId)
        : {};
    return { ...membership, ...milestones, ...seeding };
  } catch (err) {
    warnStatsUnavailable(STATS_UNAVAILABLE_MESSAGE, err, signal.aborted, requestId);
    return statsUnavailable();
  }
}
