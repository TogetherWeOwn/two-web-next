import { error } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import { catalogDb, loadCatalogDeals } from "../../../../src/games/catalog";
import { dealsJsonLd } from "../../../../src/games/catalog-seo";
import { canonicalUrl } from "../../../../src/seo";
import type { PageServerLoad } from "./$types";

export const csr = false;

export const load: PageServerLoad = async () => {
  if (env.DEALS_HUB_ENABLED !== "true") error(404, "Deals not found");
  const deals = await loadCatalogDeals(await catalogDb(env));
  const gamesEnabled = env.IGDB_GAMES_ENABLED === "true";
  const canonical = canonicalUrl(env.APP_URL, "/deals");
  return {
    deals,
    gamesEnabled,
    gameDirectoryEnabled: gamesEnabled && env.KIT_ROUTE_SEO === "true",
    hasAffiliateLinks: deals.some((deal) => deal.sponsored),
    canonical,
    jsonLd: dealsJsonLd(canonical, deals, gamesEnabled),
  };
};
