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
  const [price, repeatPrice] = url.searchParams.getAll("price");
  const freeOnly = price === "free" && repeatPrice === undefined;
  const local = await loadCatalogDeals(await catalogDb(env), undefined, store, freeOnly);
  const gda = request.method === "GET" && gdaClient(env, { timeoutMs: GDA_READ_TIMEOUT_MS });
  const repriced = gda ? await gdaDeals(gda, local) : local;
  // A newer quote can make a catalog offer paid. A quote can also expire during the read.
  const now = Date.now();
  const deals = freeOnly
    ? repriced.filter((deal) => deal.amount === 0 && Date.parse(deal.validUntil) > now)
    : repriced;
  // Filtered views and empty store pages stay out of the index.
  if (freeOnly || (store && !deals.length)) setHeaders({ "X-Robots-Tag": "noindex, follow" });
  const canonical = canonicalUrl(env.APP_URL, store ? `/deals?store=${store}` : "/deals");
  const storeName = store && DEAL_STORES[store].name;
  return {
    directory: null,
    deals,
    store: storeName ?? null,
    storeSlug: store ?? null,
    stores: Object.entries(DEAL_STORES).map(([slug, { name }]) => ({ slug, name })),
    freeOnly,
    gamesEnabled,
    hasAffiliateLinks: deals.some((deal) => deal.sponsored),
    canonical,
    jsonLd: freeOnly ? null : dealsJsonLd(canonical, deals, gamesEnabled, storeName),
  };
};
