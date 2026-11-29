import type { Env } from "../env";

export const STATE_COOKIE = "__Host-two_oauth_state";
export const STATE_TTL_SECONDS = 600;

export const discordCallbackUri = (env: Env) => `${env.APP_URL}/auth/discord/callback`;
