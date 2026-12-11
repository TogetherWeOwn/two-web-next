import { WorkerEntrypoint } from "cloudflare:workers";
import { renderWithPrivacyCache } from "./privacy-edge-cache";
import { renderPrivacyAtEdge } from "./privacy-edge-render";
import { isCleanPrivacyDocument } from "./privacy-edge-request";
import type { VersionMetadata } from "./release-tag";

type PrivacyEnv = { APP_URL: string; CF_VERSION_METADATA?: VersionMetadata };

export function createPrivacyEntrypoint<Env extends PrivacyEnv>(worker: {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response>;
}) {
  return class PrivacyEdge extends WorkerEntrypoint<Env> {
    fetch(request: Request) {
      if (!isCleanPrivacyDocument(request, this.env.APP_URL)) {
        return new Response(null, { status: 404 });
      }
      return renderWithPrivacyCache(
        request,
        this.env.CF_VERSION_METADATA,
        (work) => this.ctx.waitUntil(work),
        () => renderPrivacyAtEdge(request, () => worker.fetch(request, this.env, this.ctx)),
      );
    }
  };
}
