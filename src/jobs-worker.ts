import { exceptionClass } from "./alerts";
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

// A catalog job failure must not fail the shared cron invocation or reach the
// reconcile paging path. For jobs without their own outcome record, log a
// fixed job label and the exception class, with the sampler invocation ID
// when available.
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

// Jobs-only Worker entry (two-web-jobs, wrangler.jobs.jsonc).
// Same queue and cron handlers as src/worker.ts, no fetch handler: the web
// front (Hono today, SvelteKit in web/) and the jobs runtime deploy apart and
// share src/db and the domain modules. A queue has exactly one consumer, so
// staging consumes here after the handoff (docs/jobs-handoff.md); src/worker.ts
// only produces and owns no cron.
export default {
  queue(batch, env, ctx) {
    return observeJobsHandler("queue", env.CF_VERSION_METADATA, () => handleQueue(batch, env, ctx));
  },
  scheduled(controller, env, ctx) {
    // An IGDB outage must not cancel reconciliation or enter its paging path.
    ctx.waitUntil(catalogJob("igdb", handleIgdbScheduled(controller, env)));
    ctx.waitUntil(catalogJob("deals", handleDealsScheduled(controller, env)));
    // The game stats handler already logs its outcome before rejecting.
    ctx.waitUntil(handleGameStatsScheduled(controller, env).catch(() => undefined));
    const steamInvocationId = crypto.randomUUID();
    const steamPopularity = handleSteamPopularityScheduled(controller, env, steamInvocationId);
    ctx.waitUntil(catalogJob("steam-popularity", steamPopularity, steamInvocationId));
    // The Steam store handler includes failures in its own run summary.
    ctx.waitUntil(handleSteamStoreExtrasScheduled(controller, env).catch(() => undefined));
    ctx.waitUntil(catalogJob("global-ranks", handleGlobalRanksScheduled(controller, env)));
    ctx.waitUntil(catalogJob("community-ranks", handleCommunityRanksScheduled(controller, env)));
    return observeJobsHandler("scheduled", env.CF_VERSION_METADATA, () =>
      handleScheduled(controller, env),
    );
  },
} satisfies ExportedHandler<JobsEnv>;
