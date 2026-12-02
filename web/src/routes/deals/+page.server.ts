import { error } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import {
  CATALOG_DIRECTORY_SIZE,
  catalogDb,
  listCatalogGames,
  loadCatalogDeals,
} from "../../../../src/games/catalog";
import { dealsJsonLd } from "../../../../src/games/catalog-seo";
import { canonicalUrl } from "../../../../src/seo";
import type { PageServerLoad } from "./$types";

export const csr = false;

export const load: PageServerLoad = async ({ url, setHeaders }) => {
  if (env.DEALS_HUB_ENABLED !== "true") error(404, "Deals not found");
  const gamesEnabled = env.IGDB_GAMES_ENABLED === "true";
  if (url.searchParams.get("view") === "games") {
    const [pageParam = "1", repeat] = url.searchParams.getAll("page");
    if (!gamesEnabled || repeat !== undefined || !/^[1-9][0-9]{0,7}$/.test(pageParam)) {
      error(404, "Game catalog page not found");
    }
    const page = Number(pageParam);
    const games = await listCatalogGames(await catalogDb(env), page);
    if (!games.length) {
      if (page > 1) error(404, "Game catalog page not found");
      setHeaders({ "X-Robots-Tag": "noindex, follow" });
    }
    return {
      directory: {
        games: games.slice(0, CATALOG_DIRECTORY_SIZE).map(({ slug, name }) => ({ slug, name })),
        page,
        hasNext: games.length > CATALOG_DIRECTORY_SIZE,
      },
      canonical: canonicalUrl(env.APP_URL, `/deals?view=games${page === 1 ? "" : `&page=${page}`}`),
    };
  }
  const deals = await loadCatalogDeals(await catalogDb(env));
  const canonical = canonicalUrl(env.APP_URL, "/deals");
  return {
    directory: null,
    deals,
    gamesEnabled,
    hasAffiliateLinks: deals.some((deal) => deal.sponsored),
    canonical,
    jsonLd: dealsJsonLd(canonical, deals, gamesEnabled),
  };
};
