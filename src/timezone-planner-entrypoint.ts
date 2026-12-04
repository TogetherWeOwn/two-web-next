import { WorkerEntrypoint } from "cloudflare:workers";
import { isCleanPlannerDocument, withPlannerEdgeRequest } from "./timezone-planner-edge";

/** A named service entrypoint runs near its caller even when the app is placed in IAD. */
export function createPlannerEntrypoint<Env extends { APP_URL: string }>(worker: {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response>;
}) {
  return class PlannerEdge extends WorkerEntrypoint<Env> {
    fetch(request: Request) {
      if (!isCleanPlannerDocument(request, this.env.APP_URL)) {
        return new Response(null, { status: 404 });
      }
      return withPlannerEdgeRequest(request, () => worker.fetch(request, this.env, this.ctx));
    }
  };
}
