import type { Env } from "../env";
import { observeDealsRead } from "../http/request-observation";
import { canonicalUrl } from "../seo";
import {
  type CatalogDeal,
  type CatalogDealMeta,
  catalogDb,
  type DealStoreSlug,
  type BundleOfferRow,
  loadCatalogDealsWithMeta,
  loadDealsFilterBundleRows,
} from "./catalog";
import { type GdaDealsRoute, gdaDeals, gdaReadClient } from "./gda-read";
import { dealSteamId } from "./offer-selection";

export async function readDealsHubWithMeta(
  env: Env,
  correlation: { route: GdaDealsRoute; requestId: string | undefined },
  store?: DealStoreSlug,
  request?: Request,
  freeOnly = false,
  lowOnly = false,
  maxUsdCents?: number,
) {
  let truncated = false;
  let metaById: ReadonlyMap<string, CatalogDealMeta> = new Map();
  let withGda = false;
  const deals: CatalogDeal[] = await observeDealsRead(
    request,
    async () => {
      const result = await loadCatalogDealsWithMeta(
        await catalogDb(env),
        undefined,
        store,
        freeOnly,
        maxUsdCents,
      );
      truncated = result.truncated;
      metaById = result.metaById;
      return result.deals;
    },
    (local) => {
      // The budget applies to locally verified prices. A later refresh could change the price.
      const allowGda = maxUsdCents === undefined && (!request || request.method === "GET");
      const gda = allowGda && gdaReadClient(env);
      if (gda) {
        withGda = true;
        return gdaDeals(gda, local, correlation.route, correlation.requestId);
      }
    },
  );
  const now = Date.now();
  const filtered = deals.filter(
    (deal) =>
      Date.parse(deal.validUntil) > now &&
      (!freeOnly || deal.amount === 0) &&
      (!lowOnly || deal.isHistoricalLow),
  );
  return { deals: filtered, truncated, withGda, metaById };
}

export async function readDealsHub(
  env: Env,
  correlation: { route: GdaDealsRoute; requestId: string | undefined },
  store?: DealStoreSlug,
  request?: Request,
  freeOnly = false,
  lowOnly = false,
  maxUsdCents?: number,
) {
  return (
    await readDealsHubWithMeta(env, correlation, store, request, freeOnly, lowOnly, maxUsdCents)
  ).deals;
}

const offerLabel = (label: string) =>
  label.replace(/\r\n?|\n/g, " ").replace(/[\\[\]<>`*_~&!#=+().|-]/g, "\\$&");

export function dealsMarkdown(appUrl: string, deals: readonly CatalogDeal[]): string {
  const canonical = canonicalUrl(appUrl, "/deals");
  return [
    "# Game deals",
    "",
    `> Canonical page: ${canonical}`,
    "",
    "Disclosure: Together We Own may earn a small commission on purchases made through affiliate links, at no extra cost to you.",
    "",
    ...(deals.length
      ? deals.map((deal) => {
          const href = deal.sponsored
            ? `${canonical}?out=${encodeURIComponent(deal.id)}&source=hub`
            : deal.href;
          const affiliate = deal.sponsored ? " (affiliate link)" : "";
          const low = deal.historicalLow
            ? deal.isHistoricalLow
              ? " At its recorded low."
              : ` Recorded low: ${deal.historicalLow}.`
            : "";
          return `- ${offerLabel(deal.game)} · [${offerLabel(deal.store)}](<${href}>)${affiliate} · ${deal.price}.${low} Price checked ${deal.observedAt}. Verify the current price at the store.`;
        })
      : ["There are no verified deals available right now."]),
    "",
    "[Game data by IGDB.com](https://www.igdb.com)",
    "",
  ].join("\n");
}

export type DealsFilterBundleItem = {
  deal: CatalogDeal;
  storeKey: string;
  localPriceMinor: number;
  hubIncluded: boolean;
};

export async function readDealsFilterBundle(
  env: Env,
  correlation: { route: GdaDealsRoute; requestId: string | undefined },
  request?: Request,
) {
  let raw: Awaited<ReturnType<typeof loadDealsFilterBundleRows>> = {
    sale: [],
    free: [],
    budget: [],
    budgetComplete: false,
  };
  let withGda = false;
  const gdaByKey = new Map<string, CatalogDeal | null>();

  await observeDealsRead<CatalogDeal[]>(
    request,
    async () => {
      raw = await loadDealsFilterBundleRows(await catalogDb(env));
      return raw.sale.map((r) => r.deal);
    },
    () => {
      const gda = (!request || request.method === "GET") && gdaReadClient(env);
      if (!gda) return undefined;
      withGda = true;
      return (async () => {
        const steamDeals: CatalogDeal[] = [];
        const seen = new Set<string>();
        for (const row of [...raw.sale, ...raw.free]) {
          if (seen.has(row.deal.id)) continue;
          seen.add(row.deal.id);
          if (dealSteamId(row.deal)) {
            steamDeals.push(row.deal);
          } else {
            gdaByKey.set(row.deal.id, row.deal);
          }
        }
        if (!steamDeals.length) {
          return { deals: [], outcome: "local_only" as const };
        }
        const res = await gdaDeals(gda, steamDeals, correlation.route, correlation.requestId);
        const returnedById = new Map(res.deals.map((d) => [d.id, d]));
        for (const orig of steamDeals) {
          gdaByKey.set(orig.id, returnedById.get(orig.id) ?? null);
        }
        return res;
      })();
    },
  );

  const now = Date.now();
  const resolveBucket = (rows: readonly BundleOfferRow[], freeOnly: boolean, applyGda: boolean) => {
    const out: DealsFilterBundleItem[] = [];
    for (const row of rows) {
      const resolved = applyGda && withGda ? gdaByKey.get(row.deal.id) : row.deal;
      if (!resolved) continue;
      if (Date.parse(resolved.validUntil) <= now) continue;
      if (freeOnly && resolved.amount !== 0) continue;
      out.push({
        deal: resolved,
        storeKey: row.storeKey,
        localPriceMinor: row.localPriceMinor,
        hubIncluded: row.hubIncluded,
      });
    }
    return out;
  };

  return {
    sale: resolveBucket(raw.sale, false, true),
    free: resolveBucket(raw.free, true, true),
    budget: resolveBucket(raw.budget, false, false),
    budgetComplete: raw.budgetComplete,
    withGda,
  };
}
