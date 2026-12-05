import { env } from "cloudflare:workers";
import { markdownOk } from "../../../../src/ai-friendly/response";
import { dealsMarkdown, readDealsHub } from "../../../../src/games/deals-hub";
import { catalogNotFound, dealsHubLinked } from "../../../../src/games/routes";
import { canonicalUrl } from "../../../../src/seo";
import type { RequestHandler } from "./$types";

export const trailingSlash = "ignore";

export const GET: RequestHandler = async ({ request }) => {
  if (!dealsHubLinked(env.DEALS_HUB_ENABLED)) return catalogNotFound(request);
  const body = dealsMarkdown(env.APP_URL, await readDealsHub(env));
  const response = await markdownOk(request, env.APP_URL, body, "no-store");
  response.headers.set("link", `<${canonicalUrl(env.APP_URL, "/deals")}>; rel="canonical"`);
  return request.method === "HEAD" ? new Response(null, response) : response;
};

export const HEAD = GET;
