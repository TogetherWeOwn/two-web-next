import type { DealStore } from "./deal-prices";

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
};

function httpsUrl(raw: unknown): URL | null {
  if (typeof raw !== "string" || raw.length > 2048 || !/^https:\/\//i.test(raw)) return null;
  const url = URL.parse(raw);
  return url && !url.username && !url.password && !url.port ? url : null;
}

export function merchantProductUrl(store: DealStore, raw: unknown): URL | null {
  const url = httpsUrl(raw);
  const rule = stores[store];
  if (!url || !rule.hosts.includes(url.hostname) || !rule.path.test(url.pathname)) return null;
  return new URL(url.pathname, url.origin);
}

export function humbleImpactUrl(raw: unknown, campaign?: string, sku?: string): URL | null {
  const url = httpsUrl(raw);
  if (!url || !["humblebundle.sjv.io", "humblebundleinc.pxf.io"].includes(url.hostname))
    return null;
  const match = /^\/c\/[0-9]+\/[0-9]+\/([0-9]+)$/.exec(url.pathname);
  if (!match || (campaign !== undefined && match[1] !== campaign)) return null;
  const product = url.searchParams.get("prodsku");
  if (!product || !/^[A-Za-z0-9_.-]{1,100}$/.test(product) || (sku && sku !== product)) return null;
  const clean = new URL(url.pathname, url.origin);
  clean.searchParams.set("prodsku", product);
  return clean;
}
