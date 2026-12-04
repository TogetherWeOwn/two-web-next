import type { RequestHandler } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import { mdDeals } from "../../../../src/ai-friendly/deals-markdown";
import { markdownOk } from "../../../../src/ai-friendly/response";
import { loadDealsHubOffers } from "../../../../src/games/deals-hub";
import { catalogNotFound, dealsHubLinked } from "../../../../src/games/routes";
import { canonicalUrl } from "../../../../src/seo";

export const trailingSlash = "ignore";

export const GET: RequestHandler = async ({ request }) => {
  if (!dealsHubLinked(env.DEALS_HUB_ENABLED)) return catalogNotFound(request);
  const deals = await loadDealsHubOffers(env, true);
  const response = await markdownOk(request, env.APP_URL, mdDeals(env.APP_URL, deals), "no-store");
  response.headers.set("Link", `<${canonicalUrl(env.APP_URL, "/deals")}>; rel="canonical"`);
  return request.method === "HEAD" ? new Response(null, response) : response;
};

export const HEAD = GET;
