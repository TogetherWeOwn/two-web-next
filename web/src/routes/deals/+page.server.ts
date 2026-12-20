import { error, redirect } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import { loadDealsView, parseDealsFilterParams } from "#lib/server/deals-page.ts";
import { DEALS_EDGE_DOCUMENT, dealsEdgeDocumentTtl } from "../../../../src/deals-edge-policy";
import { CATALOG_DIRECTORY_SIZE, catalogDb, listCatalogGames } from "../../../../src/games/catalog";
import {
  recordSponsoredDealOutcome,
  resolveSponsoredOffer,
} from "../../../../src/games/sponsored-deal";
import { canonicalUrl } from "../../../../src/seo";
import type { PageServerLoad } from "./$types";

export const csr = false;

export const load: PageServerLoad = async ({ request, url, setHeaders, isDataRequest, locals }) => {
  if (env.DEALS_HUB_ENABLED !== "true") error(404, "Deals not found");
  const sponsored = url.searchParams.has("out");
  const parsed = parseDealsFilterParams(url);
  if (!parsed) {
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
  const viewData = await loadDealsView(env, request, "/deals", locals.requestId, parsed);
  if (viewData.noindex) setHeaders({ "X-Robots-Tag": "noindex, follow" });
  const edgeTtl =
    isDataRequest || locals.restoredWrite
      ? null
      : dealsEdgeDocumentTtl(request, env.APP_URL, viewData.deals);
  if (edgeTtl) setHeaders({ [DEALS_EDGE_DOCUMENT]: edgeTtl });
  return {
    directory: null,
    deals: viewData.deals,
    budget: viewData.budget,
    store: viewData.store,
    storeSlug: viewData.storeSlug,
    stores: viewData.stores,
    freeOnly: viewData.freeOnly,
    lowOnly: viewData.lowOnly,
    gamesEnabled: viewData.gamesEnabled,
    gamesBrowseHref: viewData.gamesBrowseHref,
    hasAffiliateLinks: viewData.hasAffiliateLinks,
    canonical: viewData.canonical,
    jsonLd: viewData.jsonLd,
  };
};
