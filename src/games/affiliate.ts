import type { storeAffiliateConfigs } from "../db/catalog-schema";
import {
  utmParameters,
  validAffiliateTag,
  validParamName,
  validUtmValue,
} from "./affiliate-options";
import { httpsUrl, humbleImpactUrl, merchantProductUrl } from "./deal-links";
import { DEAL_STORES } from "./deal-prices";

export type AffiliateConfig = Pick<
  typeof storeAffiliateConfigs.$inferSelect,
  | "storeKey"
  | "network"
  | "enabled"
  | "affiliateTag"
  | "utmTemplate"
  | "linkMethod"
  | "paramName"
  | "linkTemplate"
> & { productHosts: readonly string[] };
export const HUMBLE_STORE_KEY = "humble-bundle";

// Affiliate network click hosts stay in code: a network_template link must
// land on one of these, so config can never send members to another host.
const NETWORK_HOSTS: [host: RegExp, path?: RegExp][] = [
  [/^[a-z0-9-]+\.(?:sjv\.io|pxf\.io|7eer\.net)$/], // Impact
  [/^(?:www\.)?(?:anrdoezrs\.net|jdoqocy\.com|tkqlhce\.com|dpbolvw\.net)$/], // CJ
  [/^(?:www\.)?awin1\.com$/, /^\/cread\.php$/], // Awin
  [/^click\.linksynergy\.com$/, /^\/deeplink$/], // Rakuten
  [/^prf\.hn$/], // Partnerize
  [/^ad\.admitad\.com$/], // Admitad
  [/^clk\.tradedoubler\.com$/, /^\/click$/], // TradeDoubler
];
const TEMPLATE_HOST = /^https:\/\/([a-z0-9.-]+)\//;
const PLACEHOLDER = /\{(url|url_encoded|sub_id)\}/g;

/** Renders a deep-link template; null unless it lands on a known network host. */
export function networkLink(template: string, destination: string, subId: string | null) {
  const host = TEMPLATE_HOST.exec(template)?.[1];
  const targets = template.match(/\{url(?:_encoded)?\}/g)?.length;
  // No fragment: the network must receive the destination.
  if (!host || targets !== 1 || /[{}#]/.test(template.replace(PLACEHOLDER, ""))) return null;
  const values: Record<string, string> = {
    // Raw, but its delimiters cannot split the network's own parameters.
    url: destination.replace(/[%&#+]/g, encodeURIComponent),
    url_encoded: encodeURIComponent(destination),
    sub_id: subId ?? "",
  };
  const url = httpsUrl(template.replace(PLACEHOLDER, (_, key: string) => values[key] ?? ""));
  const allowed = NETWORK_HOSTS.some(
    ([hosts, path]) => hosts.test(host) && (!path || (url && path.test(url.pathname))),
  );
  return url?.hostname === host && allowed && url.href.length <= 2048 ? url.href : null;
}

/** The store's own product page, path only, on one of the row's hosts. */
function storeProductUrl(config: AffiliateConfig, raw: unknown) {
  const url = httpsUrl(raw);
  if (!url || !config.productHosts.includes(url.hostname)) return null;
  // Feed stores keep their stricter per-store path rules.
  const feed = DEAL_STORES.find((key) => key === config.storeKey);
  if (feed) return merchantProductUrl(feed, raw);
  url.search = "";
  url.hash = "";
  return url;
}

export function affiliateProductUrl(
  productUrl: string,
  config: AffiliateConfig,
  affiliateUrl?: string | null,
): string | null {
  const { storeKey, network, enabled, affiliateTag, utmTemplate, linkMethod } = config;
  const feed = DEAL_STORES.find((key) => key === storeKey);
  if (!enabled || (feed && network !== (feed === HUMBLE_STORE_KEY ? "humble" : feed))) return null;
  const url = storeProductUrl(config, productUrl);
  if (!url) return null;
  // Humble feed rows can carry the merchant's own Impact link.
  const impact = storeKey === HUMBLE_STORE_KEY && affiliateUrl;
  if (linkMethod === "param" && !impact) {
    if (!validParamName(config.paramName) || !validAffiliateTag(affiliateTag)) return null;
    url.searchParams.set(config.paramName, affiliateTag);
  }
  for (const key of utmParameters) {
    const value = utmTemplate?.[key];
    if (validUtmValue(value)) url.searchParams.set(key, value);
  }
  const subId = validAffiliateTag(affiliateTag) ? affiliateTag : null;
  if (impact) {
    const wrapper = humbleImpactUrl(affiliateUrl, productUrl);
    if (!wrapper) return null;
    wrapper.searchParams.set("u", url.href);
    if (subId) wrapper.searchParams.set("subId1", subId);
    return wrapper.href;
  }
  if (linkMethod === "network_template")
    return config.linkTemplate ? networkLink(config.linkTemplate, url.href, subId) : null;
  // Feed stores keep their path rules; other stores are bounded after serialization.
  const bounded = feed || url.href.length <= 2048;
  return bounded && (linkMethod === "none" || linkMethod === "param") ? url.href : null;
}
