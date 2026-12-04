import { sql } from "drizzle-orm";
import type { Db } from "../db/index";
import { utcPeriodShortcuts } from "../hotzones/season";
import { keyedMemberRead } from "../member-reads";
import { daysOrNull, type MemberStats, warnStatsUnavailable } from "./stats";

const SEEDING_UNAVAILABLE_MESSAGE = "Member voice seeding unavailable; keeping other stats.";

function currentUtcQuarter(now = new Date()): string {
  // The bot assigns each UTC week to the quarter containing its Monday.
  const monday = new Date(now);
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  return utcPeriodShortcuts(monday).quarter;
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
    const row = rows[0];
    if (row) {
      return {
        voiceSeeding: {
          roomsSparked: daysOrNull(row.rooms_sparked_season),
          streakDays: daysOrNull(row.current_streak_days),
          isFoundingRegular: row.is_founding_regular === true,
        },
      };
    }
  } catch (err) {
    warnStatsUnavailable(SEEDING_UNAVAILABLE_MESSAGE, err, signal.aborted, requestId);
  }
  return {};
}
