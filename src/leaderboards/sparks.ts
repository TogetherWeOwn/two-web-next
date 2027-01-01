import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
  botDatabaseUrl,
  closeClientOrThrow,
  databaseOptions,
  installPerRequestStatementBound,
} from "../db/connection";
import type { Db } from "../db/index";
import { memberReadDb } from "../db/member-reads";
import { profiles, users } from "../db/schema";
import type { Env } from "../env";
import { keyedMemberRead } from "../member-reads";
import { OVERALL_CAP } from "./captions";
import { MAX_HIDE_CONSISTENCY_ATTEMPTS, readHiddenSnapshot, readHidesRevision } from "./hidden";
import type { RankedMember } from "./members";

const CANDIDATE_CAP = 1000;

export async function readSparksRanking(
  web: Db,
  bot: Pick<Db, "execute">,
  guildId: string,
): Promise<RankedMember[]> {
  for (let attempt = 0; attempt < MAX_HIDE_CONSISTENCY_ATTEMPTS; attempt++) {
    // Bracket the cross-DB read with the bot's monotonic hide revision so a
    // concurrent switch between web and bot hides retries instead of leaking.
    const { revision, hidden } = await readHiddenSnapshot(bot, guildId);
    const hiddenSet = new Set(hidden);
    const candidates = await keyedMemberRead(() =>
      bot.execute<{ member_id: string; count: string }>(sql`
        select board.member_id, board.rooms_sparked as count
        from web_v1.voice_seeding_leaderboard board
        where board.season_id = 'all' and board.rooms_sparked > 0
        order by board.rooms_sparked desc, board.member_id asc
        limit ${sql.raw(String(CANDIDATE_CAP))}
      `),
    );
    if (candidates.length === 0) return [];

    const visible = await keyedMemberRead(() =>
      web
        .select({ id: users.id, username: users.username })
        .from(users)
        .leftJoin(profiles, eq(profiles.userId, users.id))
        .where(
          and(
            inArray(
              users.id,
              candidates.map((row) => row.member_id),
            ),
            eq(users.member, true),
            or(isNull(profiles.leaderboardOptOut), eq(profiles.leaderboardOptOut, false)),
          ),
        ),
    );
    const after = await readHidesRevision(bot, guildId);
    if (after !== revision) continue;

    const names = new Map(visible.map((row) => [row.id, row.username]));
    const ranked: RankedMember[] = [];
    for (const row of candidates) {
      if (hiddenSet.has(row.member_id)) continue;
      const username = names.get(row.member_id);
      if (username === undefined) continue;
      const count = Number(row.count);
      if (!Number.isSafeInteger(count) || count <= 0)
        throw new Error("Invalid Rooms Sparked total");
      ranked.push({ userId: row.member_id, username, count });
      if (ranked.length === OVERALL_CAP) return ranked;
    }
    if (candidates.length === CANDIDATE_CAP)
      throw new Error("Rooms Sparked candidate limit reached");
    return ranked;
  }
  throw new Error("Leaderboard hides changed while building the board");
}

export async function loadSparksRanking(env: Env, web: Db | null): Promise<RankedMember[] | null> {
  const url = botDatabaseUrl(env);
  if (!url || !web) return null;
  const client = installPerRequestStatementBound(postgres(url, databaseOptions));
  try {
    return await readSparksRanking(
      web,
      memberReadDb(drizzle(client) as unknown as Db),
      env.DISCORD_GUILD_ID,
    );
  } finally {
    await closeClientOrThrow(client, 0);
  }
}
