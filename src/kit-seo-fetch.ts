import type { Env } from "./env";
import { unhandledEndpointError } from "./error-responses";
import { decodeRoutePath } from "./http/path";
import { safeRequestId } from "./http/request-log";
import { KIT_SEO_PATHS } from "./kit-seo-routes";
import { robotsResponse, sitemapResponse } from "./seo-responses";

export async function fetchKitSeo(
  request: Request,
  env: Env,
  requestId?: string,
): Promise<Response | null> {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const pathname = decodeRoutePath(new URL(request.url).pathname);
  if (pathname === KIT_SEO_PATHS.alias)
    return new Response(null, { status: 301, headers: { location: KIT_SEO_PATHS.sitemap } });
  if (pathname !== KIT_SEO_PATHS.robots && pathname !== KIT_SEO_PATHS.sitemap) return null;

  const id = safeRequestId(requestId);
  let response: Response;
  try {
    response =
      pathname === KIT_SEO_PATHS.robots
        ? robotsResponse(env, true)
        : await sitemapResponse(request, env, id, true);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    response = await unhandledEndpointError(error, request, pathname, id);
  }
  return request.method === "HEAD" ? new Response(null, response) : response;
}
