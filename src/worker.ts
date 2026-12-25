/// <reference path="./kit-adapter.d.ts" />
import adapter from "../web/.svelte-kit/cloudflare/_worker.js";
import type { JobsEnv } from "./env";
import { handleQueue, handleScheduled } from "./jobs/worker";
import { createKitWorkerFacade } from "./kit-worker-facade";
import { createPlannerEntrypoint } from "./timezone-planner-entrypoint";

const kit = adapter as unknown as {
  fetch(request: Request, env: JobsEnv, ctx: ExecutionContext): Promise<Response>;
};
const worker = createKitWorkerFacade({
  async fetch(request: Request, env: JobsEnv, ctx: ExecutionContext) {
    return kit.fetch(request, env, ctx);
  },
  queue: handleQueue,
  scheduled: handleScheduled,
});
export const PlannerEdge = createPlannerEntrypoint(worker);
export default worker;
