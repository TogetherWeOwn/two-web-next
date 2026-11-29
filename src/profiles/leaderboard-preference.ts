import { createBotClient } from "../bot/client";
import type { Env } from "../env";
import { BotTransportError } from "../jobs/types";

export type LeaderboardPreferenceMirror = (id: string, optedOut: boolean) => Promise<void>;

export function leaderboardPreferenceMirror(env: Env): LeaderboardPreferenceMirror | undefined {
  const { BOT_ENDPOINT_URL: url, BOT_SHARED_SECRET: secret, BOT_KEY_ID: keyId } = env;
  if (!url || !secret || !keyId) return undefined;
  const bot = createBotClient({ url, keyId, secret, timeoutSeconds: 2 });
  return async (id, optedOut) => {
    const key = crypto.randomUUID();
    const attempt = () => bot.setLeaderboardOptOut(env.DISCORD_GUILD_ID, id, optedOut, key);
    const retry = await attempt().then(
      (result) => {
        if (result.ok) return false;
        if (result.retryable && result.code !== "rate_limited" && !result.retryAfterSeconds)
          return true;
        throw new Error("Bot refused leaderboard preference");
      },
      (error) => {
        if (error instanceof BotTransportError) return true;
        throw error;
      },
    );
    if (retry && !(await attempt()).ok) throw new Error("Bot refused leaderboard preference");
  };
}
