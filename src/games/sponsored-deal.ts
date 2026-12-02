import type { Env } from "../env";
import { catalogDb, loadSponsoredDeal } from "./catalog";
import { catalogNotFound, sponsoredDealFromPath } from "./routes";

export async function sponsoredDealResponse(request: Request, env: Env): Promise<Response> {
  const route = sponsoredDealFromPath(new URL(request.url).pathname);
  if (!route || env.DEALS_HUB_ENABLED !== "true") return catalogNotFound(request);

  const deal = await loadSponsoredDeal(await catalogDb(env), route.id);
  if (!deal) return catalogNotFound(request);

  // Count user-activated browser navigations. Fetches, prefetches, and HEAD
  // still get the approved destination, but do not enter the click count.
  if (
    request.method === "GET" &&
    request.headers.get("Sec-Fetch-Mode") === "navigate" &&
    request.headers.get("Sec-Fetch-User") === "?1"
  ) {
    console.info({
      event: "catalog_affiliate_click",
      slug: deal.slug,
      store: deal.store,
      source: route.source,
    });
  }
  return new Response(null, {
    status: 302,
    headers: {
      Location: deal.href,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow",
    },
  });
}
