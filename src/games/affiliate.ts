import type { storeAffiliateConfigs } from "../db/catalog-schema";
import { utmParameters, validAffiliateTag, validUtmValue } from "./affiliate-options";
import { humbleImpactUrl, merchantProductUrl } from "./deal-links";
import { DEAL_STORES } from "./deal-prices";

export type AffiliateConfig = Pick<
  typeof storeAffiliateConfigs.$inferSelect,
  "storeKey" | "network" | "enabled" | "affiliateTag" | "utmTemplate"
>;
export const HUMBLE_STORE_KEY = "humble-bundle";

export function affiliateProductUrl(
  productUrl: string,
  config: AffiliateConfig,
  affiliateUrl?: string | null,
): string | null {
  const { storeKey, network, enabled, affiliateTag, utmTemplate } = config;
  const store = DEAL_STORES.find((key) => key === storeKey);
  if (!enabled || !store || network !== (store === HUMBLE_STORE_KEY ? "humble" : store))
    return null;
  const url = merchantProductUrl(store, productUrl);
  if (!url) return null;
  // Existing Humble rows can use the merchant's direct partner link.
  if (store === HUMBLE_STORE_KEY && !affiliateUrl) {
    if (!validAffiliateTag(affiliateTag)) return null;
    url.searchParams.set("partner", affiliateTag);
  }
  for (const key of utmParameters) {
    const value = utmTemplate?.[key];
    if (validUtmValue(value)) url.searchParams.set(key, value);
  }
  if (store !== HUMBLE_STORE_KEY || !affiliateUrl) return url.href;
  const impact = humbleImpactUrl(affiliateUrl, productUrl);
  if (!impact) return null;
  impact.searchParams.set("u", url.href);
  if (validAffiliateTag(affiliateTag)) impact.searchParams.set("subId1", affiliateTag);
  return impact.href;
}
