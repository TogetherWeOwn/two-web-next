import { env } from "cloudflare:workers";
import { fetchKitFeaturedLegacy } from "../../../../src/admin/kit-featured-legacy";

export const featuredLegacy = ({ request, locals }: { request: Request; locals: App.Locals }) => {
  if (!locals.requestId) throw new Error("Featured bookmarks require an admitted request");
  return fetchKitFeaturedLegacy(request, env, locals.requestId);
};
