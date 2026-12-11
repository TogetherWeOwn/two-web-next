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

const feedNetworks = {
  [HUMBLE_STORE_KEY]: "humble",
  steam: "steam",
  "2game": "2game",
  indiegala: "direct",
} as const;

// Affiliate network click hosts and their destination field stay in code: a
// network_template link must land on one of these hosts and carry the verified
// product URL as the network's only destination.
type Destination = (url: URL) => string | null | undefined;
const query =
  (key: string): Destination =>
  (url) => {
    const values = url.searchParams.getAll(key);
    return values.length === 1 ? values[0] : null;
  };
const partnerize: Destination = (url) => {
  const parts = url.pathname.split("/destination:");
  try {
    return parts.length === 2 ? decodeURIComponent(parts[1] ?? "") : null;
  } catch {
    return null;
  }
};
const NETWORK_HOSTS: [host: RegExp, path: RegExp | null, destination: Destination][] = [
  [/^[a-z0-9-]+\.(?:sjv\.io|pxf\.io|7eer\.net)$/, null, query("u")], // Impact
  [/^(?:www\.)?(?:anrdoezrs\.net|jdoqocy\.com|tkqlhce\.com|dpbolvw\.net)$/, null, query("url")], // CJ
  [/^(?:www\.)?awin1\.com$/, /^\/cread\.php$/, query("ued")], // Awin
  [/^click\.linksynergy\.com$/, /^\/deeplink$/, query("murl")], // Rakuten
  [/^prf\.hn$/, null, partnerize], // Partnerize
  [/^ad\.admitad\.com$/, null, query("ulp")], // Admitad
  [/^clk\.tradedoubler\.com$/, /^\/click$/, query("url")], // TradeDoubler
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
  const allowed = url && networkDestination(url.href) === destination;
  return url?.hostname === host && allowed && url.href.length <= 2048 ? url.href : null;
}

/** The product URL a network link carries, or null for any other link. */
export function networkDestination(href: string) {
  const url = httpsUrl(href);
  const network = NETWORK_HOSTS.find(
    ([hosts, path]) => url && hosts.test(url.hostname) && (!path || path.test(url.pathname)),
  );
  return (url && network?.[2](url)) ?? null;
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
  if (!enabled || (feed && network !== feedNetworks[feed])) return null;
  if (storeKey === "indiegala" && (linkMethod !== "param" || config.paramName !== "ref"))
    return null;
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
