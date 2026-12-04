import type { CatalogDeal } from "../games/catalog";
import { canonicalUrl } from "../seo";
import { mdInlineText } from "./md";

function offerLabel(value: string): string {
  return mdInlineText(value).replace(/[`*_~&]/g, "\\$&");
}

export function mdDeals(appUrl: string, deals: readonly CatalogDeal[]): string {
  const canonical = canonicalUrl(appUrl, "/deals");
  const out = ["# Game deals", "", `> Canonical page: ${canonical}`, ""];
  if (deals.some(({ sponsored }) => sponsored)) {
    out.push(
      `**Disclosure.** Some links on this page are affiliate links. We may earn a commission when you buy through them, at no extra cost to you. [How affiliate links work (Terms, section 7)](${canonicalUrl(appUrl, "/terms")}).`,
      "",
    );
  }
  if (!deals.length) out.push("There are no verified deals available right now.", "");
  for (const deal of deals) {
    const href = deal.sponsored
      ? `${canonical}?out=${encodeURIComponent(deal.id)}&source=hub`
      : deal.href;
    const low = deal.isHistoricalLow
      ? "At its recorded low"
      : `Recorded low: ${deal.historicalLow}`;
    out.push(
      `- ${offerLabel(deal.game)} · ${offerLabel(deal.store)} · ${deal.price}`,
      ...(deal.historicalLow ? [`  - ${low}`] : []),
      `  - Price checked: ${deal.observedAt}. Verify the current price at the store.`,
      `  - [View on ${offerLabel(deal.store)}](<${href}>)${deal.sponsored ? " (affiliate link)" : ""}`,
    );
  }
  out.push("", "[Game data by IGDB.com](https://www.igdb.com)", "");
  return out.join("\n");
}
