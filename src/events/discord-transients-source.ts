import type { LiveReading } from "../discord-live/hub";
import { readLive } from "../discord-live/reader";
import type { Env } from "../env";
import type { DiscordTransient } from "../islands/contracts";
import { cachedDiscordEventsSource } from "./discord-transients-cached";
import { shownTransients } from "./discord-transients-live";
import type { DiscordEventsSource } from "./discord-transients-types";

type EnvWithDiscord = Env & { DISCORD_EVENTS?: DiscordEventsSource };

/**
 * Discord's scheduled events: from the bot's live feed while it runs, otherwise
 * from Discord itself through the shared snapshot. Pass `live` when the page
 * has already read the feed.
 */
export function discordEventsSource(env: Env, live?: LiveReading | null): DiscordEventsSource {
  const injected = (env as EnvWithDiscord).DISCORD_EVENTS;
  if (injected) return injected;
  let rest: DiscordEventsSource | undefined;
  let readAt: number | undefined;
  return {
    lastReadFailed: () => rest?.lastReadFailed() ?? false,
    lastReadFailure: () => rest?.lastReadFailure?.() ?? null,
    lastReadSnapshotAt: () => (rest ? rest.lastReadSnapshotAt?.() : readAt),
    async upcoming(now = new Date()): Promise<DiscordTransient[]> {
      const reading = live === undefined ? await readLive(env, null) : live;
      if (reading?.facts?.scheduledEvents) {
        readAt = Date.now() - reading.ageMs;
        return shownTransients(reading.facts.scheduledEvents, now);
      }
      rest ??= cachedDiscordEventsSource(env);
      return rest.upcoming(now);
    },
  };
}
