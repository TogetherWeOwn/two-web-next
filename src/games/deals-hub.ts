import type { Env } from "../env";
import { canonicalUrl } from "../seo";
import { type CatalogDeal, catalogDb, type DealStoreSlug, loadCatalogDeals } from "./catalog";
import { gdaClient } from "./gda";
import { GDA_READ_TIMEOUT_MS, gdaDeals } from "./gda-read";

export async function readDealsHub(
  env: Env,
  {
    store,
    withGda = true,
    freeOnly = false,
    maxUsdCents,
  }: { store?: DealStoreSlug; withGda?: boolean; freeOnly?: boolean; maxUsdCents?: number } = {},
) {
  const local = await loadCatalogDeals(
    await catalogDb(env),
    undefined,
    store,
    freeOnly,
    maxUsdCents,
  );
  // The budget applies to locally verified prices. A later refresh could change the price.
  const gda =
    maxUsdCents === undefined && withGda && gdaClient(env, { timeoutMs: GDA_READ_TIMEOUT_MS });
  const deals = gda ? await gdaDeals(gda, local) : local;
  if (!freeOnly) return deals;

  // A newer quote can make a catalog offer paid. A quote can also expire during the read.
  const now = Date.now();
  return deals.filter((deal) => deal.amount === 0 && Date.parse(deal.validUntil) > now);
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
