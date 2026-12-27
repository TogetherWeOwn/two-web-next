import { error, redirect } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import {
  DEALS_EDGE_DOCUMENT,
  dealsEdgeDocumentTtl,
  dealsEdgeTtlSeconds,
} from "../../../../src/deals-edge-policy";
import {
  CATALOG_DIRECTORY_SIZE,
  catalogDb,
  DEAL_STORES,
  dealStoreSlug,
  listCatalogGames,
} from "../../../../src/games/catalog";
import { dealsJsonLd } from "../../../../src/games/catalog-seo";
import { dealsBudgetCents } from "../../../../src/games/deals-budget";
import { readDealsHub } from "../../../../src/games/deals-hub";
import { gamesBrowseHref } from "../../../../src/games/routes";
import {
  recordSponsoredDealOutcome,
  resolveSponsoredOffer,
} from "../../../../src/games/sponsored-deal";
import { canonicalUrl } from "../../../../src/seo";
import type { PageServerLoad } from "./$types";

export const csr = false;

export const load: PageServerLoad = async ({ request, url, setHeaders, isDataRequest, locals }) => {
  if (env.DEALS_HUB_ENABLED !== "true") error(404, "Deals not found");
  const [storeParam, repeatStore] = url.searchParams.getAll("store");
  const store = storeParam === undefined ? undefined : dealStoreSlug(storeParam);
  const sponsored = url.searchParams.has("out");
  if (
    storeParam !== undefined &&
    (!store || repeatStore !== undefined || sponsored || url.searchParams.has("view"))
  ) {
    if (sponsored) recordSponsoredDealOutcome(request, "rejected");
    error(404, "Store deals not found");
  }
  if (sponsored) {
    const offer = await resolveSponsoredOffer(request, env);
    if (!offer) error(404, "Offer not found");
    if (!offer.location) {
      error(404, { message: "Offer unavailable", offerUnavailable: true });
    }
    setHeaders({ "X-Robots-Tag": "noindex, nofollow" });
    redirect(302, offer.location, { external: [new URL(offer.location).origin] });
  }
  const gamesEnabled = env.IGDB_GAMES_ENABLED === "true";
  const [view, repeatView] = url.searchParams.getAll("view");
  if (view === "games") {
    const [pageParam = "1", repeat] = url.searchParams.getAll("page");
    if (
      !gamesEnabled ||
      repeatView !== undefined ||
      repeat !== undefined ||
      !/^[1-9][0-9]{0,7}$/.test(pageParam)
    ) {
      error(404, "Game catalog page not found");
    }
    // The old directory and the index have different page sizes and sort orders.
    if (env.GAMES_INDEX_ENABLED === "true") redirect(301, "/games");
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
  const lowOnly = price === "low" && repeatPrice === undefined;
  const [budgetParam = "", repeatBudget] = store ? [] : url.searchParams.getAll("price_max");
  const maxUsdCents = dealsBudgetCents(budgetParam);
  const invalidBudget =
    repeatBudget !== undefined || (budgetParam !== "" && maxUsdCents === undefined);
  const { deals, expiring } = invalidBudget
    ? { deals: [], expiring: [] }
    : await readDealsHub(
        env,
        { route: "/deals", requestId: locals.requestId },
        store,
        request,
        freeOnly,
        lowOnly,
        maxUsdCents,
      );
  const budget = store
    ? null
    : {
        value: invalidBudget || maxUsdCents === undefined ? "" : (maxUsdCents / 100).toFixed(2),
        invalid: invalidBudget,
      };
  if (
    freeOnly ||
    lowOnly ||
    invalidBudget ||
    maxUsdCents !== undefined ||
    (store && !deals.length)
  ) {
    setHeaders({ "X-Robots-Tag": "noindex, follow" });
  }
  const edgeTtl =
    isDataRequest || locals.restoredWrite
      ? null
      : dealsEdgeDocumentTtl(request, env.APP_URL, expiring);
  if (edgeTtl) setHeaders({ [DEALS_EDGE_DOCUMENT]: edgeTtl });
  const canonical = canonicalUrl(env.APP_URL, store ? `/deals?store=${store}` : "/deals");
  const storeName = store && DEAL_STORES[store].name;
  return {
    directory: null,
    // Seconds the filter script may reuse this view. Landing pages get no script (null).
    filterFresh:
      url.searchParams.has("price") || url.searchParams.has("price_max")
        ? dealsEdgeTtlSeconds(expiring)
        : null,
    deals,
    budget,
    store: storeName ?? null,
    storeSlug: store ?? null,
    stores: Object.entries(DEAL_STORES).map(([slug, { name }]) => ({ slug, name })),
    freeOnly,
    lowOnly,
    gamesEnabled,
    gamesBrowseHref: gamesBrowseHref(env),
    hasAffiliateLinks: deals.some((deal) => deal.sponsored),
    canonical,
    jsonLd:
      freeOnly || lowOnly || invalidBudget || maxUsdCents !== undefined
        ? null
        : dealsJsonLd(canonical, deals, gamesEnabled, storeName),
  };
};
