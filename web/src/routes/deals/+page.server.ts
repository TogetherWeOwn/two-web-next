import { error, redirect } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import {
  CATALOG_DIRECTORY_SIZE,
  catalogDb,
  DEAL_STORES,
  dealStoreSlug,
  listCatalogGames,
  loadCatalogDeals,
} from "../../../../src/games/catalog";
import { dealsJsonLd } from "../../../../src/games/catalog-seo";
import { gdaClient } from "../../../../src/games/gda";
import { GDA_READ_TIMEOUT_MS, gdaDeals } from "../../../../src/games/gda-read";
import { sponsoredDealLocation } from "../../../../src/games/sponsored-deal";
import { canonicalUrl } from "../../../../src/seo";
import type { PageServerLoad } from "./$types";

export const csr = false;

export const load: PageServerLoad = async ({ request, url, setHeaders }) => {
  if (env.DEALS_HUB_ENABLED !== "true") error(404, "Deals not found");
  const [storeParam, repeatStore] = url.searchParams.getAll("store");
  const store = storeParam === undefined ? undefined : dealStoreSlug(storeParam);
  // A store page stands alone: never mix it with a redirect or the directory.
  if (
    storeParam !== undefined &&
    (!store ||
      repeatStore !== undefined ||
      url.searchParams.has("out") ||
      url.searchParams.has("view"))
  ) {
    error(404, "Store deals not found");
  }
  if (url.searchParams.has("out")) {
    const location = await sponsoredDealLocation(request, env);
    if (!location) error(404, "Offer not found");
    setHeaders({ "X-Robots-Tag": "noindex, nofollow" });
    redirect(302, location, { external: [new URL(location).origin] });
  }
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
  const local = await loadCatalogDeals(await catalogDb(env), undefined, store);
  // Only GET pages spend GDA quota; HEAD and the rest serve the catalog.
  const gda = request.method === "GET" && gdaClient(env, { timeoutMs: GDA_READ_TIMEOUT_MS });
  const deals = gda ? await gdaDeals(gda, local) : local;
  // A paused merchant leaves its store page empty; keep that out of the index.
  if (store && !deals.length) setHeaders({ "X-Robots-Tag": "noindex, follow" });
  const canonical = canonicalUrl(env.APP_URL, store ? `/deals?store=${store}` : "/deals");
  const storeName = store && DEAL_STORES[store].name;
  return {
    directory: null,
    deals,
    store: storeName ?? null,
    stores: Object.entries(DEAL_STORES).map(([slug, { name }]) => ({ slug, name })),
    gamesEnabled,
    hasAffiliateLinks: deals.some((deal) => deal.sponsored),
    canonical,
    jsonLd: dealsJsonLd(canonical, deals, gamesEnabled, storeName),
  };
};
