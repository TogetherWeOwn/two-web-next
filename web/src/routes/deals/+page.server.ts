import { error } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import { catalogDb, loadCatalogDeals } from "../../../../src/games/catalog";
import { canonicalUrl } from "../../../../src/seo";
import type { PageServerLoad } from "./$types";

export const csr = false;

export const load: PageServerLoad = async () => {
  if (env.DEALS_HUB_ENABLED !== "true") error(404, "Deals not found");
  return {
    deals: await loadCatalogDeals(await catalogDb(env)),
    canonical: canonicalUrl(env.APP_URL, "/deals"),
  };
};
