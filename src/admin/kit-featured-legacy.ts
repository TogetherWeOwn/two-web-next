import { Context } from "hono";
import type { Env } from "../env";
import { internalErrorHandler } from "../errors";
import { adminGuard } from "./guard";
import {
  KIT_ADMIN_FEATURED_LEGACY_ROUTES,
  matchKitFeaturedLegacyEdit,
} from "./kit-featured-legacy-routes";
import { featuredLegacyCreate, featuredLegacyEdit, featuredLegacyIndex } from "./legacy-bookmarks";
import type { QueuePreviewVars } from "./queue-preview";

const [index, create, edit] = KIT_ADMIN_FEATURED_LEGACY_ROUTES;
const fixedBookmarks = new Map<string, typeof featuredLegacyIndex>([
  [index.path, featuredLegacyIndex],
  [create.path, featuredLegacyCreate],
]);

export async function fetchKitFeaturedLegacy(request: Request, env: Env, requestId: string) {
  const path = new URL(request.url).pathname;
  const fixed = fixedBookmarks.get(path);
  const legacyId = matchKitFeaturedLegacyEdit(path) ?? "";
  if ((request.method !== "GET" && request.method !== "HEAD") || (!fixed && !legacyId)) {
    return new Response(null, { status: 404 });
  }

  const route = fixed ? path : edit.path;
  const admitModerator = adminGuard(undefined, route);
  const c = new Context<QueuePreviewVars>(request, { env, path });
  c.set("requestId", requestId);
  let response: Response;
  try {
    const denied = await admitModerator(c, async () => {
      if (fixed) fixed(c);
      else await featuredLegacyEdit(c, legacyId);
    });
    response = denied ?? c.res;
  } catch (error) {
    response = await internalErrorHandler(error, c, route);
  }
  return request.method === "HEAD" ? new Response(null, response) : response;
}
