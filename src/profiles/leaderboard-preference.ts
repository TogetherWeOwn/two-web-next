import { createBotClient } from "../bot/client";
import type { Env } from "../env";
import { BotTerminalError } from "../jobs/types";

export class LeaderboardSyncPending extends Error {}
export type LeaderboardPreferenceMirror = (
  id: string,
  intent: {
    key: string;
    optedOut: boolean;
  },
) => Promise<void>;

export function leaderboardPreferenceMirror(env: Env): LeaderboardPreferenceMirror | undefined {
  const { BOT_ENDPOINT_URL: url, BOT_SHARED_SECRET: secret, BOT_KEY_ID: keyId } = env;
  if (!url || !secret || !keyId) return undefined;
  const bot = createBotClient({ url, keyId, secret, timeoutSeconds: 2 });
  return async (id, { key, optedOut }) => {
    const result = await bot.setLeaderboardOptOut(env.DISCORD_GUILD_ID, id, optedOut, key);
    if (!result.ok) throw new BotTerminalError("Bot refused leaderboard preference");
  };
}
