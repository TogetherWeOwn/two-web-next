import { dbFor } from "./admin/db";
import { readKitHomeCounts, withLiveCounts } from "./counts";
import { readLive } from "./discord-live/reader";
import type { Env } from "./env";
import { discordEventsSource } from "./events/discord-transients-source";
import { cachedFeatured, cachedHomeUpcoming } from "./home-cache";

export async function prepareKitHomePanels(
  env: Env,
  request: Request,
  viewer: Promise<string | null> = Promise.resolve(null),
) {
  const now = new Date();
  const requestId = request.headers.get("cf-ray") ?? undefined;
  const openDb = () => dbFor({ env });
  const upcoming = async () => {
    const live = await readLive(env, await viewer);
    const source = () => discordEventsSource(env, live);
    const events = await cachedHomeUpcoming(env, openDb, source, now, requestId, live?.eventsRev);
    return { live, events };
  };
  const [counts, { live, events: homeUpcoming }, featured] = await Promise.all([
    readKitHomeCounts(env, requestId),
    upcoming(),
    cachedFeatured(env, openDb, now, requestId),
  ]);
  return { ...withLiveCounts(counts, live), homeUpcoming, featured, live };
}

export type KitHomePanels = Awaited<ReturnType<typeof prepareKitHomePanels>>;
