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

/** Maximum retries when the bot's hide revision changes during a board read. */
export const MAX_HIDE_CONSISTENCY_ATTEMPTS = 3;

function parseRevision(raw: unknown): string {
  if (typeof raw !== "string" && typeof raw !== "number")
    throw new Error("Leaderboard hides are unknown for this guild");
  const revision = String(raw).trim();
  if (!/^[0-9]+$/.test(revision)) throw new Error("Leaderboard hides are unknown for this guild");
  return revision;
}

/**
 * Snapshot the monotonic hide revision together with members hidden by a
 * Discord choice, an analytics opt-out or server staff. The IDs only filter the
 * ranking query and never reach the page, so hidden members are not recorded as
 * viewed. Throws when the guild does not match, staff confirmation is missing,
 * or `hides_revision` is absent or invalid.
 */
export async function readHiddenSnapshot(
  bot: Pick<Db, "execute">,
  guildId: string,
): Promise<{ revision: string; hidden: string[] }> {
  const rows = await nonSensitiveRead("leaderboard-hides", () =>
    bot.execute<{
      guild_id: string | null;
      hides_revision: string | number | null;
      member_id: string | null;
    }>(sql`
      select known.guild_id, rev.hides_revision, hidden.member_id
      from web_v1.leaderboard_visibility known
      join web_v1.leaderboard_hide_revision rev on true
      left join web_v1.leaderboard_hidden_members hidden on true
      where known.support_hides_confirmed
    `),
  );
  if (rows.length === 0 || rows.some((row) => row.guild_id !== guildId))
    throw new Error("Leaderboard hides are unknown for this guild");
  const revisions = new Set(rows.map((row) => parseRevision(row.hides_revision)));
  if (revisions.size !== 1) throw new Error("Leaderboard hides are unknown for this guild");
  return {
    revision: [...revisions][0]!,
    hidden: rows.flatMap((row) => (row.member_id === null ? [] : [row.member_id])),
  };
}

/** Re-read only the confirmed monotonic hide revision to bracket a cross-DB read. */
export async function readHidesRevision(
  bot: Pick<Db, "execute">,
  guildId: string,
): Promise<string> {
  const rows = await nonSensitiveRead("leaderboard-hides-revision", () =>
    bot.execute<{ guild_id: string | null; hides_revision: string | number | null }>(sql`
      select known.guild_id, rev.hides_revision
      from web_v1.leaderboard_visibility known
      join web_v1.leaderboard_hide_revision rev on true
      where known.support_hides_confirmed
    `),
  );
  if (rows.length !== 1 || rows[0]!.guild_id !== guildId)
    throw new Error("Leaderboard hides are unknown for this guild");
  return parseRevision(rows[0]!.hides_revision);
}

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
  return (await readHiddenSnapshot(bot, guildId)).hidden;
}

/** Hermetic tests inject a bot handle here, as they do with ADMIN_DB. */
type EnvWithBotReads = Env & { BOT_READS?: Db };

export async function withBotHideReads<T>(
  env: Env,
  read: (bot: Pick<Db, "execute">) => Promise<T>,
): Promise<T | null> {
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
  if (!db) return null;
  const rank = async (bot: Pick<Db, "execute">) => {
    for (let attempt = 0; attempt < MAX_HIDE_CONSISTENCY_ATTEMPTS; attempt++) {
      const { revision, hidden } = await readHiddenSnapshot(bot, env.DISCORD_GUILD_ID);
      const ranked = await loadMemberRanking(db, hidden, window, game, scope, viewerId);
      const after = await readHidesRevision(bot, env.DISCORD_GUILD_ID);
      if (after === revision) return ranked;
    }
    throw new Error("Leaderboard hides changed while building the board");
  };
  return withBotHideReads(env, rank);
}
