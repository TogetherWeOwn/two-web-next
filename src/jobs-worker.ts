import { exceptionClass } from "./alerts";
export { LiveHub } from "./discord-live/hub";
import type { JobsEnv } from "./env";
import { handleDealsScheduled } from "./games/deals-job";
import { handleCommunityRanksScheduled } from "./games/community-ranks";
import { handleGameStatsScheduled } from "./games/game-stats-job";
import { handleGlobalRanksScheduled } from "./games/global-ranks";
import { handleIgdbScheduled } from "./games/igdb-job";
import { handleSteamPopularityScheduled } from "./games/steam-popularity-job";
import { handleSteamStoreExtrasScheduled } from "./games/store-extras-job";
import { observeJobsHandler } from "./jobs/observation";
import { handleQueue, handleScheduled } from "./jobs/worker";

const catalogJob = (
  job: "igdb" | "deals" | "steam-popularity" | "global-ranks" | "community-ranks",
  work: Promise<unknown>,
  invocationId?: string,
) =>
  work.catch((error: unknown) => {
    console.warn("Catalog job failed.", {
      job,
      exception: exceptionClass(error),
      ...(invocationId && { invocation_id: invocationId }),
    });
  });

export default {
  queue(batch, env, ctx) {
    return observeJobsHandler("queue", env.CF_VERSION_METADATA, () => handleQueue(batch, env, ctx));
  },
  scheduled(controller, env, ctx) {
    ctx.waitUntil(catalogJob("igdb", handleIgdbScheduled(controller, env)));
    ctx.waitUntil(catalogJob("deals", handleDealsScheduled(controller, env)));
    ctx.waitUntil(handleGameStatsScheduled(controller, env).catch(() => undefined));
    const steamInvocationId = crypto.randomUUID();
    const steamPopularity = handleSteamPopularityScheduled(controller, env, steamInvocationId);
    ctx.waitUntil(catalogJob("steam-popularity", steamPopularity, steamInvocationId));
    ctx.waitUntil(handleSteamStoreExtrasScheduled(controller, env).catch(() => undefined));
    ctx.waitUntil(catalogJob("global-ranks", handleGlobalRanksScheduled(controller, env)));
    ctx.waitUntil(catalogJob("community-ranks", handleCommunityRanksScheduled(controller, env)));
    return observeJobsHandler("scheduled", env.CF_VERSION_METADATA, () =>
      handleScheduled(controller, env),
    );
  },
} satisfies ExportedHandler<JobsEnv>;
