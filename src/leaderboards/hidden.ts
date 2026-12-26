import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
  botDatabaseUrl,
  closeClient,
  databaseOptions,
  installPerRequestStatementBound,
} from "../db/connection";
import type { Db } from "../db/index";
import { memberReadDb } from "../db/member-reads";
import type { Env } from "../env";
import type { SeasonWindow } from "../hotzones/season";
import { nonSensitiveRead } from "../member-reads";
import { loadMemberRanking, type MemberScope, type RankedMember } from "./members";

/**
 * Members hidden by a Discord choice, an analytics opt-out or server staff.
 * The IDs only filter the ranking query and never reach the page, so hidden
 * members are not recorded as viewed. A bot database that does not name this
 * guild throws: an empty list there would not mean nobody is hidden. So does one
 * whose earlier support hides staff have not confirmed as recorded.
 */
export async function readHiddenMembers(
  bot: Pick<Db, "execute">,
  guildId: string,
): Promise<string[]> {
  const rows = await nonSensitiveRead("leaderboard-hides", () =>
    bot.execute<{ guild_id: string | null; member_id: string | null }>(sql`
      select known.guild_id, hidden.member_id
      from web_v1.leaderboard_visibility known
      left join web_v1.leaderboard_hidden_members hidden on true
      where known.support_hides_confirmed
    `),
  );
  if (rows.length === 0 || rows.some((row) => row.guild_id !== guildId))
    throw new Error("Leaderboard hides are unknown for this guild");
  return rows.flatMap((row) => (row.member_id === null ? [] : [row.member_id]));
}

/** Hermetic tests inject a bot handle here, as they do with ADMIN_DB. */
type EnvWithBotReads = Env & { BOT_READS?: Db };

/** The members the bot hides, or null when no bot database can say. Unknown hides throw. */
export async function loadHiddenMembers(env: Env): Promise<string[] | null> {
  const read = (bot: Pick<Db, "execute">) => readHiddenMembers(bot, env.DISCORD_GUILD_ID);
  const injected = (env as EnvWithBotReads).BOT_READS;
  if (injected) return read(memberReadDb(injected));
  const url = botDatabaseUrl(env);
  if (!url) return null;
  const client = installPerRequestStatementBound(postgres(url, databaseOptions));
  try {
    return await read(memberReadDb(drizzle(client) as unknown as Db));
  } finally {
    await closeClient(client, 0);
  }
}

/** The events ranking, or null when nothing can say who is hidden. */
export async function loadEventsRanking(
  env: Env,
  db: Db | null,
  window: SeasonWindow,
  game: string | null,
  scope: MemberScope = "overall",
  viewerId?: string,
): Promise<RankedMember[] | null> {
  const hidden = db && (await loadHiddenMembers(env));
  return hidden && loadMemberRanking(db, hidden, window, game, scope, viewerId);
}
