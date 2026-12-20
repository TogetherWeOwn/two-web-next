import { env } from "cloudflare:workers";
import { loadDealsView, parseDealsFilterParams } from "#lib/server/deals-page.ts";
import { type CatalogDeal, DEAL_STORES } from "../../../../../src/games/catalog";
import { formatDealCheckedTime } from "../../../../../src/games/deal-format";
import { readDealsFilterBundle } from "../../../../../src/games/deals-hub";
import { dealGameHref } from "../../../../../src/games/offer-selection";
import { catalogNotFound } from "../../../../../src/games/routes";
import { canonicalUrl } from "../../../../../src/seo";
import type { RequestHandler } from "./$types";

function serializeDeal(
  deal: CatalogDeal,
  storeKey: string,
  localPriceMinor: number | null,
  observedLabels: Record<string, string>,
  hubIncluded?: boolean,
) {
  if (!(deal.observedAt in observedLabels)) {
    observedLabels[deal.observedAt] = formatDealCheckedTime(deal.observedAt);
  }
  return {
    id: deal.id,
    game: deal.game,
    slug: deal.slug,
    gameHref: dealGameHref(deal),
    ...(deal.coverUrl ? { coverUrl: deal.coverUrl } : {}),
    store: deal.store,
    storeKey,
    href: deal.href,
    ...(deal.sponsored ? { sponsored: true } : {}),
    price: deal.price,
    amount: deal.amount,
    currency: deal.currency,
    ...(localPriceMinor !== null ? { localPriceMinor } : {}),
    ...(deal.regularPrice ? { regularPrice: deal.regularPrice } : {}),
    ...(deal.percentOff ? { percentOff: deal.percentOff } : {}),
    ...(deal.historicalLow ? { historicalLow: deal.historicalLow } : {}),
    ...(deal.isHistoricalLow ? { isHistoricalLow: true } : {}),
    observedAt: deal.observedAt,
    validUntil: deal.validUntil,
    ...(hubIncluded ? { hubIncluded: true } : {}),
  };
}

export const GET: RequestHandler = async ({ request, url, locals }) => {
  if (env.DEALS_HUB_ENABLED !== "true") return catalogNotFound(request);
  if (url.searchParams.has("out") || url.searchParams.has("view")) return catalogNotFound(request);
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex, nofollow",
  };
  const stores = Object.entries(DEAL_STORES).map(([slug, { key, name }]) => ({ slug, name, key }));
  const observedLabels: Record<string, string> = {};

  if (url.searchParams.get("bundle") === "1") {
    const bundle = await readDealsFilterBundle(
      env,
      { route: "/deals/filter", requestId: locals.requestId },
      request,
    );
    const payload = {
      bundle: true,
      stores,
      gamesEnabled: env.IGDB_GAMES_ENABLED === "true",
      canonicalOrigin: new URL(canonicalUrl(env.APP_URL, "/deals")).origin,
      withGda: bundle.withGda,
      budgetComplete: bundle.budgetComplete,
      observedLabels,
      sale: bundle.sale.map((r) =>
        serializeDeal(r.deal, r.storeKey, r.localPriceMinor, observedLabels, r.hubIncluded),
      ),
      free: bundle.free.map((r) =>
        serializeDeal(r.deal, r.storeKey, r.localPriceMinor, observedLabels, r.hubIncluded),
      ),
      budget: bundle.budget.map((r) =>
        serializeDeal(r.deal, r.storeKey, r.localPriceMinor, observedLabels),
      ),
    };
    return new Response(JSON.stringify(payload), { status: 200, headers });
  }

  const parsed = parseDealsFilterParams(url);
  if (!parsed) return catalogNotFound(request);
  const viewData = await loadDealsView(env, request, "/deals/filter", locals.requestId, parsed, {
    includeJsonLd: false,
  });
  const payload = {
    store: viewData.store,
    storeSlug: viewData.storeSlug,
    stores,
    freeOnly: viewData.freeOnly,
    lowOnly: viewData.lowOnly,
    budget: viewData.budget,
    gamesEnabled: viewData.gamesEnabled,
    hasAffiliateLinks: viewData.hasAffiliateLinks,
    canonical: viewData.canonical,
    title: viewData.title,
    description: viewData.description,
    truncated: viewData.truncated,
    withGda: viewData.withGda,
    observedLabels,
    deals: viewData.deals.map((deal) => {
      const meta = viewData.metaById.get(deal.id);
      return serializeDeal(
        deal,
        meta?.storeKey ?? "",
        meta?.localPriceMinor ?? null,
        observedLabels,
      );
    }),
  };
  return new Response(JSON.stringify(payload), { status: 200, headers });
};
