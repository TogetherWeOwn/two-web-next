export const DEAL_STORES = ["humble-bundle", "steam", "2game", "indiegala"] as const;
export type DealStore = (typeof DEAL_STORES)[number];

const stores: Record<DealStore, { hosts: string[]; path: RegExp }> = {
  "humble-bundle": {
    hosts: ["humblebundle.com", "www.humblebundle.com"],
    path: /^\/store\/[a-z0-9]+(?:-[a-z0-9]+)*\/?$/,
  },
  steam: {
    hosts: ["store.steampowered.com"],
    path: /^\/app\/[1-9][0-9]{0,9}\/?$/,
  },
  "2game": {
    hosts: ["2game.com", "www.2game.com"],
    path: /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?[a-z0-9]+(?:-[a-z0-9]+)*\/?$/,
  },
  indiegala: {
    hosts: ["www.indiegala.com"],
    path: /^\/store\/game\/[a-z0-9]+(?:-[a-z0-9]+)*\/[0-9A-Za-z_]{1,48}$/,
  },
};

export function httpsUrl(raw: unknown): URL | null {
  if (typeof raw !== "string" || raw.length > 2048 || !/^https:\/\//i.test(raw)) return null;
  const url = URL.parse(raw);
  return url && !url.username && !url.password && !url.port ? url : null;
}

export function merchantHttpsUrl(store: DealStore, raw: unknown): URL | null {
  const url = httpsUrl(raw);
  return url && stores[store].hosts.includes(url.hostname) ? url : null;
}

export function merchantProductUrl(store: DealStore, raw: unknown): URL | null {
  const url = merchantHttpsUrl(store, raw);
  return url && stores[store].path.test(url.pathname) ? new URL(url.pathname, url.origin) : null;
}

export function humbleImpactUrl(raw: unknown, productUrl: string, campaign?: string, sku?: string) {
  const url = httpsUrl(raw);
  if (!url || !["humblebundle.sjv.io", "humblebundleinc.pxf.io"].includes(url.hostname))
    return null;
  const match = /^\/c\/[0-9]+\/[0-9]+\/([0-9]+)$/.exec(url.pathname);
  if (!match || (campaign !== undefined && match[1] !== campaign)) return null;
  const product = url.searchParams.get("prodsku");
  if (!product || !/^[A-Za-z0-9_.-]{1,100}$/.test(product) || (sku && sku !== product)) return null;
  const landing = merchantProductUrl("humble-bundle", productUrl);
  if (!landing) return null;
  const deepLink = url.searchParams.get("u");
  if (deepLink && merchantProductUrl("humble-bundle", deepLink)?.href !== landing.href) return null;
  const clean = new URL(url.pathname, url.origin);
  clean.searchParams.set("prodsku", product);
  clean.searchParams.set("u", landing.href);
  const source = url.searchParams.get("intsrc");
  if (source && /^[A-Za-z0-9_-]{1,100}$/.test(source)) clean.searchParams.set("intsrc", source);
  return clean;
}
