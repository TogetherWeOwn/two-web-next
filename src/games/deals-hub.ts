import type { Expiring } from "../deals-edge-policy";
import type { Env } from "../env";
import { observeDealsRead } from "../http/request-observation";
import { canonicalUrl } from "../seo";
import { type CatalogDeal, catalogDb, type DealStoreSlug, loadCatalogDeals } from "./catalog";
import { type GdaDealsRoute, gdaDeals, gdaReadClient } from "./gda-read";

/**
 * The offers /deals shows, and every date that can change them. Hidden offers count: one that a
 * quote or a filter keeps off the page can come back when the quote expires.
 */
export async function readDealsHub(
  env: Env,
  correlation: { route: GdaDealsRoute; requestId: string | undefined },
  store?: DealStoreSlug,
  request?: Request,
  freeOnly = false,
  lowOnly = false,
  maxUsdCents?: number,
): Promise<{ deals: CatalogDeal[]; expiring: Expiring[] }> {
  let quoteChanges: Expiring[] = [];
  const deals = await observeDealsRead(
    request,
    async () =>
      loadCatalogDeals(await catalogDb(env), undefined, store, freeOnly, maxUsdCents, lowOnly),
    (local) => {
      // The budget applies to locally verified prices. A later refresh could change the price.
      const withGda = maxUsdCents === undefined && (!request || request.method === "GET");
      const gda = withGda && gdaReadClient(env);
      if (!gda) return;
      return gdaDeals(gda, local, correlation.route, correlation.requestId).then((read) => {
        quoteChanges = read.quoteChanges ?? [];
        return read;
      });
    },
  );
  const now = Date.now();
  return {
    // A newer quote can change the price and clear the recorded-low claim.
    deals: deals.filter(
      (deal) =>
        Date.parse(deal.validUntil) > now &&
        (!freeOnly || deal.amount === 0) &&
        (!lowOnly || deal.isHistoricalLow),
    ),
    expiring: [...deals, ...quoteChanges],
  };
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
