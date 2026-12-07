import type { Env } from "../env";
import { observeDealsRead } from "../http/request-observation";
import { canonicalUrl } from "../seo";
import { type CatalogDeal, catalogDb, type DealStoreSlug, loadCatalogDeals } from "./catalog";
import { gdaClient } from "./gda";
import { GDA_READ_TIMEOUT_MS, type GdaDealsRoute, gdaDeals } from "./gda-read";

export async function readDealsHub(
  env: Env,
  correlation: { route: GdaDealsRoute; requestId: string | undefined },
  store?: DealStoreSlug,
  request?: Request,
  freeOnly = false,
  lowOnly = false,
) {
  const deals = await observeDealsRead(
    request,
    async () => loadCatalogDeals(await catalogDb(env), undefined, store, freeOnly),
    (local) => {
      const withGda = !request || request.method === "GET";
      const gda = withGda && gdaClient(env, { timeoutMs: GDA_READ_TIMEOUT_MS });
      if (gda) return gdaDeals(gda, local, correlation.route, correlation.requestId);
    },
  );
  // Any offer can expire while the read waits on the Game Data API, including a local fallback.
  // A newer quote can also make a catalog offer paid, which only the Free view rules out.
  // The recorded-low view is a read-only filter; a newer quote may have cleared the flag.
  const now = Date.now();
  return deals.filter(
    (deal) =>
      Date.parse(deal.validUntil) > now &&
      (!freeOnly || deal.amount === 0) &&
      (!lowOnly || deal.isHistoricalLow),
  );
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
