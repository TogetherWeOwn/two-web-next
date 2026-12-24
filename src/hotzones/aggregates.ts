import { and, eq, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { events } from "../db/admin-schema";
import { joinAttempts, profiles } from "../db/schema";
import type { Db } from "../db/index";
import { JOIN_ATTEMPT_RETENTION_DAYS } from "../jobs/constants";
import {
  JOIN_ATTEMPT_RETENTION_MONTHS,
  V12_EFFECTIVE_AT,
  joinAttemptPruneCutoff,
} from "../jobs/retention";
import { pgSeasonBound, type SeasonWindow } from "./season";
import { WEEKDAY_NAMES as WEEKDAY_NAMES_SOURCE } from "./weekday-names";

export const HOTZONE_SIGNALS = ["joins", "voice", "games"] as const;
export type HotzoneSignal = (typeof HOTZONE_SIGNALS)[number];

export function isHotzoneSignal(raw: string): raw is HotzoneSignal {
  return (HOTZONE_SIGNALS as readonly string[]).includes(raw);
}

export const WEEKDAY_NAMES = WEEKDAY_NAMES_SOURCE;

export type HeatGrid = number[][];

export function emptyGrid(): HeatGrid {
  return Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0));
}

export function gridTotal(cells: HeatGrid): number {
  let total = 0;
  for (const row of cells) for (const n of row) total += n;
  return total;
}

export const JOIN_SUCCESS_OUTCOMES = ["added", "already_member"] as const;

export const JOINS_GRID_STATEMENT_TIMEOUT_MS = 2000;

export async function loadJoinsGrid(
  db: Db | null,
  window: SeasonWindow,
): Promise<{ cells: HeatGrid; total: number; eventCount: number }> {
  const cells = emptyGrid();
  if (!db) return { cells, total: 0, eventCount: 0 };
  // Year-0 bounds cannot bind (Postgres has no year 0): clamp them to the
  // empty range at 0001-01-01, leaving every other bound untouched.
  const inWindow =
    window.kind === "all"
      ? null
      : { start: pgSeasonBound(window.start), end: pgSeasonBound(window.end) };
  const dow = sql`extract(dow from ${joinAttempts.createdAt} at time zone 'UTC')::int`;
  const hr = sql`extract(hour from ${joinAttempts.createdAt} at time zone 'UTC')::int`;
  const { buckets, eventCount } = await db.transaction(async (tx) => {
    await tx.execute(
      sql.raw(`SET LOCAL statement_timeout = '${JOINS_GRID_STATEMENT_TIMEOUT_MS}ms'`),
    );
    const buckets = await tx
      .select({ dow, hr, n: sql`count(*)::int` })
      .from(joinAttempts)
      .leftJoin(profiles, eq(profiles.userId, joinAttempts.discordId))
      .where(
        and(
          inArray(joinAttempts.outcome, [...JOIN_SUCCESS_OUTCOMES]),
          or(isNull(profiles.leaderboardOptOut), eq(profiles.leaderboardOptOut, false)),
          inWindow ? gte(joinAttempts.createdAt, inWindow.start) : undefined,
          inWindow ? lt(joinAttempts.createdAt, inWindow.end) : undefined,
        ),
      )
      .groupBy(dow, hr);
    const counted = await tx
      .select({ n: sql`count(*)::int` })
      .from(events)
      .where(
        and(
          inArray(events.status, ["published", "past"]),
          inWindow ? gte(events.startsAt, inWindow.start) : undefined,
          inWindow ? lt(events.startsAt, inWindow.end) : undefined,
        ),
      );
    return { buckets, eventCount: Number(counted[0]?.n ?? 0) };
  });
  for (const row of buckets) {
    const dow = Number(row.dow);
    const hr = Number(row.hr);
    const n = Number(row.n);
    if (!Number.isInteger(dow) || dow < 0 || dow > 6) continue;
    if (!Number.isInteger(hr) || hr < 0 || hr > 23) continue;
    if (!Number.isFinite(n) || n <= 0) continue;
    cells[dow]![hr]! += n;
  }
  return { cells, total: gridTotal(cells), eventCount };
}

const policyDate = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" });

export function joinsRetentionNote(window: SeasonWindow, now: Date = new Date()): string | null {
  const cutoff = joinAttemptPruneCutoff(now, V12_EFFECTIVE_AT);
  if (window.kind === "window" && window.start >= cutoff) return null;

  const policy =
    now < V12_EFFECTIVE_AT
      ? `Join attempts are kept for ${JOIN_ATTEMPT_RETENTION_DAYS} days.`
      : `Join attempts from before the ${policyDate.format(V12_EFFECTIVE_AT)} privacy policy update are kept for ${JOIN_ATTEMPT_RETENTION_DAYS} days. Attempts from that update onward are kept for ${JOIN_ATTEMPT_RETENTION_MONTHS} months.`;
  if (window.kind === "all")
    return `${policy} The all-time view shows the recorded joins still available.`;
  const coverage =
    window.end <= cutoff
      ? "Join attempts from this season are past their retention period."
      : "Some join attempts from this season are past their retention period.";
  return `${policy} ${coverage} Scheduled gatherings are counted separately.`;
}
