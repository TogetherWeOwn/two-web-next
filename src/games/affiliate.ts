import type { storeAffiliateConfigs } from "../db/catalog-schema";

export type AffiliateConfig = Pick<
  typeof storeAffiliateConfigs.$inferSelect,
  "storeKey" | "network" | "enabled" | "affiliateTag" | "utmTemplate"
>;

export const HUMBLE_STORE_KEY = "humble-bundle";
const humbleOrigins = new Set(["https://www.humblebundle.com", "https://humblebundle.com"]);
const utmParameters = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"];

export function affiliateProductUrl(productUrl: string, config: AffiliateConfig): string | null {
  const { storeKey, network, enabled, affiliateTag, utmTemplate } = config;
  if (!enabled || storeKey !== HUMBLE_STORE_KEY || network !== "humble") return null;
  if (!affiliateTag || !/^[a-zA-Z0-9_-]{1,100}$/.test(affiliateTag)) return null;
  if (productUrl.length > 2_048 || !URL.canParse(productUrl)) return null;
  const source = new URL(productUrl);
  // Rebuild approved product URLs without incoming query strings or fragments.
  if (
    !humbleOrigins.has(source.origin) ||
    source.username ||
    source.password ||
    !/^\/store\/[a-z0-9]+(?:-[a-z0-9]+)*\/?$/.test(source.pathname)
  )
    return null;

  const url = new URL(source.pathname, source.origin);
  url.searchParams.set("partner", affiliateTag);
  for (const key of utmParameters) {
    const value = utmTemplate?.[key];
    if (typeof value === "string" && /^[a-zA-Z0-9._ -]{1,100}$/.test(value)) {
      url.searchParams.set(key, value);
    }
  }
  return url.href;
}
