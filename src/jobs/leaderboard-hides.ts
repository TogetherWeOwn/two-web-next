import type postgres from "postgres";
import { assertBotConfigured, send } from "../bot/client-transport";
import type { JobsEnv } from "../env";
import { savedHides } from "../leaderboards/discord-sync";
import { BotTerminalError, BotTransportError } from "./types";

type HidesEnv = Pick<
  JobsEnv,
  "BOT_ENDPOINT_URL" | "BOT_KEY_ID" | "BOT_SHARED_SECRET" | "DISCORD_GUILD_ID"
>;

/**
 * Send the bot every member who hides from leaderboards here, so `/leaderboard`
 * and `/rank` hide them too. Each run sends the full list with its read time:
 * a missed or repeated run needs no repair, and the bot drops a late older
 * list. The bot withholds its boards until this list matches what members have
 * saved here, so a Worker without bot credentials skips this. A bot whose
 * database purged this server stores none of it and says so; that is no failure.
 */
export async function syncLeaderboardHides(
  db: postgres.Sql,
  env: HidesEnv,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const { BOT_ENDPOINT_URL: url, BOT_KEY_ID: keyId, BOT_SHARED_SECRET: secret } = env;
  if (!url && !keyId && !secret) return;
  assertBotConfigured({ url, keyId, secret });
  const [list] = await db.begin(async (tx) => {
    await tx`set local statement_timeout = '5s'`;
    // One read at a time, stamped after the lock, so a later time never carries older choices.
    await tx`select pg_advisory_xact_lock(hashtextextended('leaderboard-hides', 0))`;
    return tx<{ as_of: string; member_ids: string[] }[]>`
      select to_char(statement_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as as_of,
        coalesce(json_agg(user_id order by user_id), '[]'::json) as member_ids
      from (${savedHides(tx)}) saved
    `;
  });
  const answer = await send(
    { url: url!, keyId: keyId!, secret: secret!, timeoutSeconds: 5, fetchFn, strictReceipt: true },
    {
      action: "leaderboard_hides.sync",
      guild_id: env.DISCORD_GUILD_ID,
      as_of: list!.as_of,
      member_ids: list!.member_ids,
    },
    null,
  );
  if (!answer.ok) {
    const Refusal = answer.failure.retryable ? BotTransportError : BotTerminalError;
    throw new Refusal("Bot refused the leaderboard hides");
  }
  if (answer.result.applied === true || answer.result.skipped === "superseded") return;
  if (answer.result.skipped === "guild_purged") {
    console.warn("Bot refused the leaderboard hides of a purged server.", {
      event: "leaderboard_hides.guild_purged",
    });
    return;
  }
  throw new BotTerminalError("Bot did not apply the leaderboard hides");
}
