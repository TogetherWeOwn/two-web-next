import app from "./index";
import { withErrorReference } from "./http/error-reference";
import { requestReference } from "./http/request-observation";
import type { JobsEnv } from "./env";
import { handleQueue, handleScheduled } from "./jobs/worker";
import { installSitePageRenderer } from "./site-page";
import { renderHonoSitePage } from "./site-page-hono";
import { createPlannerEntrypoint } from "./timezone-planner-entrypoint";

installSitePageRenderer(renderHonoSitePage);

const worker = {
  async fetch(request: Request, env: JobsEnv, ctx?: ExecutionContext) {
    const response = await app.fetch(request, env, ctx);
    return withErrorReference(request, response, requestReference(request));
  },
  queue: handleQueue,
  scheduled: handleScheduled,
} satisfies ExportedHandler<JobsEnv>;
export const PlannerEdge = createPlannerEntrypoint(worker);
export default worker;
