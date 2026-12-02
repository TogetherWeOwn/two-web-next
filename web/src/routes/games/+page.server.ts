import { error } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import { CATALOG_DIRECTORY_SIZE, catalogDb, listCatalogGames } from "../../../../src/games/catalog";
import { catalogPageNumber } from "../../../../src/games/routes";
import { canonicalUrl } from "../../../../src/seo";
import type { PageServerLoad } from "./$types";

export const csr = false;

export const load: PageServerLoad = async ({ url, setHeaders }) => {
  setHeaders({ "Cache-Control": "no-store" });
  const requestedPages = url.searchParams.getAll("page");
  const page = catalogPageNumber(requestedPages[0] ?? "1");
  if (env.IGDB_GAMES_ENABLED !== "true" || page === undefined || requestedPages.length > 1) {
    setHeaders({ "X-Robots-Tag": "noindex, nofollow" });
    error(404, "Game catalog page not found");
  }
  const games = await listCatalogGames(await catalogDb(env), page);
  if (page > 1 && !games.length) {
    setHeaders({ "X-Robots-Tag": "noindex, nofollow" });
    error(404, "Game catalog page not found");
  }
  return {
    games: games.slice(0, CATALOG_DIRECTORY_SIZE).map(({ slug, name }) => ({ slug, name })),
    page,
    hasNext: games.length > CATALOG_DIRECTORY_SIZE,
    dealsEnabled: env.DEALS_HUB_ENABLED === "true",
    canonical: canonicalUrl(env.APP_URL, page === 1 ? "/games" : `/games?page=${page}`),
  };
};
