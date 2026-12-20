import type { Env } from "../../../../src/env";
import {
  type CatalogDeal,
  type CatalogDealMeta,
  DEAL_STORES,
  type DealStoreSlug,
  dealStoreSlug,
} from "../../../../src/games/catalog";
import { dealsJsonLd } from "../../../../src/games/catalog-seo";
import { dealsBudgetCents } from "../../../../src/games/deals-budget";
import { readDealsHubWithMeta } from "../../../../src/games/deals-hub";
import type { GdaDealsRoute } from "../../../../src/games/gda-read";
import { gamesBrowseHref } from "../../../../src/games/routes";
import { canonicalUrl } from "../../../../src/seo";

export type ParsedDealsFilter = {
  store: DealStoreSlug | undefined;
  freeOnly: boolean;
  lowOnly: boolean;
  maxUsdCents: number | undefined;
  invalidBudget: boolean;
};

export function parseDealsFilterParams(url: URL): ParsedDealsFilter | null {
  const [storeParam, repeatStore] = url.searchParams.getAll("store");
  const store = storeParam === undefined ? undefined : dealStoreSlug(storeParam);
  if (
    storeParam !== undefined &&
    (!store ||
      repeatStore !== undefined ||
      url.searchParams.has("out") ||
      url.searchParams.has("view"))
  ) {
    return null;
  }
  const [price, repeatPrice] = url.searchParams.getAll("price");
  const freeOnly = price === "free" && repeatPrice === undefined;
  const lowOnly = price === "low" && repeatPrice === undefined;
  const [budgetParam = "", repeatBudget] = store ? [] : url.searchParams.getAll("price_max");
  const maxUsdCents = dealsBudgetCents(budgetParam);
  const invalidBudget =
    repeatBudget !== undefined || (budgetParam !== "" && maxUsdCents === undefined);
  return { store, freeOnly, lowOnly, maxUsdCents, invalidBudget };
}

export function dealsMeta(storeName: string | undefined) {
  return {
    title: storeName ? `${storeName} game deals` : "Game deals",
    description: storeName
      ? `Current ${storeName} game deals and free games, with the lowest price Together We Own has recorded for each. Check the offer before you buy.`
      : "Compare game deals from verified stores, see the lowest price Together We Own has recorded, and check the current offer before you buy.",
  };
}

export async function loadDealsView(
  env: Env,
  request: Request,
  route: GdaDealsRoute,
  requestId: string | undefined,
  parsed: ParsedDealsFilter,
  options: { includeJsonLd?: boolean } = {},
) {
  const { store, freeOnly, lowOnly, maxUsdCents, invalidBudget } = parsed;
  const gamesEnabled = env.IGDB_GAMES_ENABLED === "true";
  const result: {
    deals: CatalogDeal[];
    truncated: boolean;
    withGda: boolean;
    metaById: ReadonlyMap<string, CatalogDealMeta>;
  } = invalidBudget
    ? { deals: [], truncated: false, withGda: false, metaById: new Map() }
    : await readDealsHubWithMeta(
        env,
        { route, requestId },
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
  const noindex =
    freeOnly ||
    lowOnly ||
    invalidBudget ||
    maxUsdCents !== undefined ||
    Boolean(store && !result.deals.length);
  const canonical = canonicalUrl(env.APP_URL, store ? `/deals?store=${store}` : "/deals");
  const storeName = store && DEAL_STORES[store].name;
  const stores = Object.entries(DEAL_STORES).map(([slug, { name }]) => ({ slug, name }));
  const jsonLd =
    options.includeJsonLd === false ||
    freeOnly ||
    lowOnly ||
    invalidBudget ||
    maxUsdCents !== undefined
      ? null
      : dealsJsonLd(canonical, result.deals, gamesEnabled, storeName);
  return {
    deals: result.deals,
    truncated: result.truncated,
    withGda: result.withGda,
    metaById: result.metaById,
    budget,
    noindex,
    store: storeName ?? null,
    storeSlug: store ?? null,
    stores,
    freeOnly,
    lowOnly,
    gamesEnabled,
    gamesBrowseHref: gamesBrowseHref(env),
    hasAffiliateLinks: result.deals.some((deal) => deal.sponsored),
    canonical,
    jsonLd,
    ...dealsMeta(storeName),
  };
}
