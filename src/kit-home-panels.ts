import { dbFor } from "./admin/db";
import { readKitHomeCounts } from "./counts";
import type { Env } from "./env";
import { discordEventsSource } from "./events/discord-transients-source";
import { cachedFeatured, cachedHomeUpcoming } from "./home-cache";

export async function prepareKitHomePanels(env: Env, request: Request) {
  const now = new Date();
  const requestId = request.headers.get("cf-ray") ?? undefined;
  const openDb = () => dbFor({ env });
  const [counts, homeUpcoming, featured] = await Promise.all([
    readKitHomeCounts(env, requestId),
    cachedHomeUpcoming(env, openDb, () => discordEventsSource(env), now, undefined, requestId),
    cachedFeatured(env, openDb, now, undefined, requestId),
  ]);
  return { ...counts, homeUpcoming, featured };
}

export type KitHomePanels = Awaited<ReturnType<typeof prepareKitHomePanels>>;
