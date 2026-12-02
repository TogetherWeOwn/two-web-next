import type { Env } from "./env";
import { unhandledEndpointError } from "./error-responses";
import { catalogSitemapFromPath } from "./games/routes";
import { safeRequestId } from "./http/request-log";
import { KIT_SEO_PATHS } from "./kit-seo-routes";
import { robotsResponse, sitemapResponse } from "./seo-responses";

/**
 * Detached adapter for the literal SEO GET and HEAD endpoints. The caller
 * owns ingress (including trusted host), alias fallback and global response
 * headers. The shared sitemap handler owns events-read admission.
 */
export async function fetchKitSeo(
  request: Request,
  env: Env,
  requestId?: string,
): Promise<Response | null> {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const { pathname } = new URL(request.url);
  if (
    pathname !== KIT_SEO_PATHS.robots &&
    pathname !== KIT_SEO_PATHS.sitemap &&
    !catalogSitemapFromPath(pathname)
  )
    return null;

  const id = safeRequestId(requestId);
  let response: Response;
  try {
    response =
      pathname === KIT_SEO_PATHS.robots
        ? robotsResponse(env, true)
        : await sitemapResponse(request, env, id, true);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    response = await unhandledEndpointError(error, request, pathname, env.DISCORD_INVITE_URL, id);
  }
  return request.method === "HEAD" ? new Response(null, response) : response;
}
