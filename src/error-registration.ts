import type { Hono } from "hono";
import type { Env } from "./env";
import { internalErrorHandler, notFoundHandler } from "./error-responses";
import { withPinnedAssetCache } from "./pinned-assets";
import { isPublicApiPath, publicApiNotFound } from "./public-data/unknown-path";

export function registerErrorHandlers(app: Hono<{ Bindings: Env }>): void {
  app.notFound(async (c) => {
    if (isPublicApiPath(c.req.path)) return publicApiNotFound(c.get("requestId"));
    // run_worker_first admits every request through TrustHosts before a
    // static lookup. ASSETS.fetch never re-enters the user Worker.
    if (c.env?.ASSETS && (c.req.method === "GET" || c.req.method === "HEAD")) {
      const asset = await c.env.ASSETS.fetch(c.req.raw);
      if (asset.status !== 404)
        return withPinnedAssetCache(c.req.url, new Response(asset.body, asset));
    }
    return notFoundHandler(c);
  });
  app.onError((err, c) => internalErrorHandler(err, c));
}
