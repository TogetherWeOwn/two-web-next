import type { Expiring } from "../deals-edge-policy";
import type { Env } from "../env";
import { type DealsReadOutcome, observeDealsRead } from "../http/request-observation";
import { canonicalUrl } from "../seo";
import {
  CATALOG_OFFER_LIMIT,
  type CatalogDeal,
  catalogDb,
  type DealsCursor,
  type DealStoreSlug,
  loadCatalogDealsPage,
} from "./catalog";
import { GDA_READ_TIMEOUT_MS, type GdaDealsRoute, gdaDeals, gdaReadClient } from "./gda-read";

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
  const quoteChanges: Expiring[] = [];
  let db: ReturnType<typeof catalogDb> | undefined;
  const readPage = async (cursor?: DealsCursor) =>
    loadCatalogDealsPage(
      await (db ??= catalogDb(env)),
      undefined,
      store,
      freeOnly,
      maxUsdCents,
      lowOnly,
      cursor,
    );
  const visible = (deal: CatalogDeal, now: number) =>
    Date.parse(deal.validUntil) > now &&
    (!freeOnly || deal.amount === 0) &&
    (!lowOnly || deal.isHistoricalLow);

  const { deals } = await observeDealsRead(
    request,
    () => readPage(),
    (local) => {
      // The budget applies to locally verified prices. A later refresh could change the price.
      const withGda = maxUsdCents === undefined && (!request || request.method === "GET");
      const gda = withGda && gdaReadClient(env);
      if (!gda) return;
      return (async () => {
        const deadline = performance.now() + GDA_READ_TIMEOUT_MS;
        const refreshed: CatalogDeal[] = [];
        let visibleLows: CatalogDeal[] = [];
        let outcome: DealsReadOutcome = "local_only";
        let page = local;
        for (;;) {
          const read = await gdaDeals(
            gda,
            page.deals,
            correlation.route,
            correlation.requestId,
            deadline,
          );
          refreshed.push(...read.deals);
          quoteChanges.push(...(read.quoteChanges ?? []));
          if (outcome === "local_only" || read.outcome === "upstream_fallback") {
            outcome = read.outcome;
          }
          if (!lowOnly || !page.next || deadline - performance.now() < 1) break;
          // A newer quote can clear a low claim. Keep reading in catalog order until the page fills.
          const now = Date.now();
          visibleLows = [...visibleLows, ...read.deals].filter((deal) => visible(deal, now));
          if (visibleLows.length >= CATALOG_OFFER_LIMIT) break;
          page = await readPage(page.next);
        }
        return { deals: { ...page, deals: refreshed }, outcome };
      })();
    },
  );
  const now = Date.now();
  return {
    deals: deals.filter((deal) => visible(deal, now)).slice(0, CATALOG_OFFER_LIMIT),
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
