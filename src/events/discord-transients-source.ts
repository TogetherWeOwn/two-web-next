// Discord transients: the request-level factory (structural split of
// ./discord-transients; zero behavior change).

import type { Env } from "../env";
import { cachedDiscordEventsSource } from "./discord-transients-cached";
import type { DiscordEventsSource } from "./discord-transients-types";

type EnvWithDiscord = Env & { DISCORD_EVENTS?: DiscordEventsSource };

export function discordEventsSource(env: Env): DiscordEventsSource {
  return (env as EnvWithDiscord).DISCORD_EVENTS ?? cachedDiscordEventsSource(env);
}
