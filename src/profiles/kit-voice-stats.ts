import { DrizzleQueryError, sql } from "drizzle-orm";
import type { Db } from "../db/index";
import { memberReadDb } from "../db/member-reads";
import { utcPeriodShortcuts } from "../hotzones/season";
import { keyedMemberRead } from "../member-reads";
import {
  daysOrNull,
  MEMBER_MILESTONES_CAP,
  membershipFacts,
  milestoneFacts,
  readMemberStats,
  warnStatsUnavailable,
  withOwnedStatsClient,
  type MemberStats,
} from "./stats";

const SEEDING_UNAVAILABLE_MESSAGE = "Member voice seeding unavailable; keeping other stats.";

function currentUtcQuarter(now = new Date()): string {
  // The bot assigns each UTC week to the quarter containing its Monday.
  const monday = new Date(now);
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  return utcPeriodShortcuts(monday).quarter;
}

function voiceSeedingFacts(row: Record<string, unknown> | null | undefined) {
  return row
    ? {
        voiceSeeding: {
          roomsSparked: daysOrNull(row.rooms_sparked_season),
          streakDays: daysOrNull(row.current_streak_days),
          isFoundingRegular: row.is_founding_regular === true,
        },
      }
    : {};
}

export async function readKitVoiceSeeding(
  connection: Pick<Db, "execute">,
  id: string,
  signal: AbortSignal,
  requestId: unknown,
): Promise<Pick<MemberStats, "voiceSeeding">> {
  try {
    const season = currentUtcQuarter();
    const rows = await keyedMemberRead(
      () =>
        connection.execute(sql`
          select member_id, rooms_sparked_season, current_streak_days, is_founding_regular
          from web_v1.member_voice_seeding
          where member_id = ${id} and season_id = ${season} limit 1
        `),
      signal,
    );
    return voiceSeedingFacts(rows[0]);
  } catch (err) {
    warnStatsUnavailable(SEEDING_UNAVAILABLE_MESSAGE, err, signal.aborted, requestId);
  }
  return {};
}

export function readOwnedKitMemberStats(
  db: Pick<Db, "execute" | "$client">,
  id: string,
  signal: AbortSignal,
): Promise<MemberStats | null> {
  return withOwnedStatsClient(db, signal, async () => {
    const connection = memberReadDb(db as Db);
    try {
      // Every subquery is for the same owner. The outer row supplies the
      // observed key and a membership miss cannot return either optional leg.
      const [row] = await keyedMemberRead(
        () =>
          connection.execute<{
            milestones: Record<string, unknown>[] | null;
            seeding: Record<string, unknown> | null;
          }>(sql`
          select m.member_id, m.joined_at, m.tenure_days, m.rank_key, m.is_current_member,
            (select json_agg(r order by r.occurred_at desc, r.milestone asc, r.detail asc nulls last)
              from (select milestone, occurred_at, detail from web_v1.member_milestones
                where member_id = m.member_id order by occurred_at desc, milestone asc, detail asc nulls last
                limit ${sql.raw(String(MEMBER_MILESTONES_CAP + 1))}) r) as milestones,
            (select row_to_json(s) from (
                select rooms_sparked_season, current_streak_days, is_founding_regular
                from web_v1.member_voice_seeding
                where member_id = m.member_id and season_id = ${currentUtcQuarter()} limit 1
              ) s) as seeding
          from web_v1.members m where m.member_id = ${id} limit 1
        `),
        signal,
      );
      if (!row) return null;
      return {
        ...membershipFacts(row),
        ...milestoneFacts(row.milestones ?? []),
        ...voiceSeedingFacts(row.seeding),
      };
    } catch (error) {
      const cause = error instanceof DrizzleQueryError ? error.cause : error;
      const code = (cause as { code?: string } | null)?.code;
      // Older Bot schemas and grants can omit an optional view or column.
      // Read the legs separately in the remaining budget to keep available facts.
      if (!signal.aborted && (code === "42P01" || code === "42703" || code === "42501"))
        return readMemberStats(db, id, signal, undefined, readKitVoiceSeeding);
      throw error;
    }
  });
}
