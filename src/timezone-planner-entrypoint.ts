import { WorkerEntrypoint } from "cloudflare:workers";
import type { VersionMetadata } from "./release-tag";
import { isCleanPlannerDocument, renderPlannerWithEdgeCache } from "./timezone-planner-edge";

type PlannerEnv = { APP_URL: string; CF_VERSION_METADATA?: VersionMetadata };

/** A named entrypoint runs near its caller even when the app is placed in IAD. */
export function createPlannerEntrypoint<Env extends PlannerEnv>(worker: {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response>;
}) {
  return class PlannerEdge extends WorkerEntrypoint<Env> {
    fetch(request: Request) {
      if (!isCleanPlannerDocument(request, this.env.APP_URL)) {
        return new Response(null, { status: 404 });
      }
      return renderPlannerWithEdgeCache(
        request,
        this.env.CF_VERSION_METADATA,
        (work) => this.ctx.waitUntil(work),
        () => worker.fetch(request, this.env, this.ctx),
      );
    }
  };
}
