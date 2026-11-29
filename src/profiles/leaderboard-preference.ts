import { createBotClient } from "../bot/client";
import type { ProfileRow } from "../db/schema";
import type { Env } from "../env";
import { BotTerminalError, BotTransportError } from "../jobs/types";

declare const __TWO_WEB_1033_COMPAT__: boolean;

export class LeaderboardSyncPending extends Error {}
export type LeaderboardPreferenceMirror = (
  id: string,
  intent: NonNullable<ProfileRow["leaderboardSync"]>,
) => Promise<void>;

export function leaderboardPreferenceMirror(env: Env): LeaderboardPreferenceMirror | undefined {
  if (typeof __TWO_WEB_1033_COMPAT__ !== "undefined" && __TWO_WEB_1033_COMPAT__) return undefined;
  const { BOT_ENDPOINT_URL: url, BOT_SHARED_SECRET: secret, BOT_KEY_ID: keyId } = env;
  if (env.LEADERBOARD_SYNC_ENABLED !== "1" || !url || !secret || !keyId) return undefined;
  const bot = createBotClient({ url, keyId, secret, timeoutSeconds: 2.5 });
  return async (id, { key, optedOut }) => {
    const result = await bot.setLeaderboardOptOut(env.DISCORD_GUILD_ID, id, optedOut, key);
    if (!result.ok) {
      const Refusal = result.retryable ? BotTransportError : BotTerminalError;
      throw new Refusal("Bot refused leaderboard preference");
    }
  };
}
