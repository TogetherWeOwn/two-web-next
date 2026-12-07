import type { JobsEnv } from "../env";
import { httpsUrl, humbleImpactUrl, merchantHttpsUrl, merchantProductUrl } from "./deal-links";
import type { DealStore, StorePrice } from "./deal-prices";

const LIMIT = 12;
const MINUTES_30 = 30 * 60 * 1000;
const MAX_RESPONSE = 256 * 1024;
const merchantKey = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}$/;
const steamAppId = /^[1-9][0-9]{0,9}$/;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

type Product = Pick<StorePrice, "offerKey" | "igdbId" | "productUrl">;
type DealFeedEnv = Pick<
  JobsEnv,
  | "DEALS_PRODUCT_MAP"
  | "IMPACT_ACCOUNT_SID"
  | "IMPACT_AUTH_TOKEN"
  | "IMPACT_HUMBLE_CATALOG_ID"
  | "IMPACT_HUMBLE_CAMPAIGN_ID"
  | "TWO_GAME_FEED_URL"
  | "GDA_API_URL"
  | "GDA_API_KEY"
>;

function products(raw: string | undefined, store: DealStore): Product[] {
  if (!raw || raw.length > 32_768) throw new Error("Deals product map missing or oversized");
  const map = record(JSON.parse(raw));
  const entries = Object.entries(record(map[store]));
  if (entries.length > LIMIT) throw new Error("Too many mappings for one store");
  return entries.map(([offerKey, value]) => {
    const binding = record(value);
    const igdbId = store === "steam" ? value : binding.igdbId;
    const url = merchantProductUrl(
      store,
      store === "steam" ? `https://store.steampowered.com/app/${offerKey}` : binding.productUrl,
    );
    if (
      !(store === "steam" ? steamAppId : merchantKey).test(offerKey) ||
      typeof igdbId !== "number" ||
      !Number.isInteger(igdbId) ||
      igdbId < 1 ||
      igdbId > 2_147_483_647 ||
      !url
    )
      throw new Error("Invalid verified deal product mapping");
    return { offerKey, igdbId, productUrl: url.href };
  });
}

async function fetchJson(fetcher: typeof fetch, url: URL, authorization?: string) {
  const response = await fetcher(url, {
    headers: { accept: "application/json", ...(authorization ? { authorization } : {}) },
    redirect: "manual",
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {});
    if (response.status === 404) return undefined;
    throw new Error(`Store feed request failed (${response.status})`);
  }
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  const reader = response.body.getReader();
  let text = "";
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return JSON.parse(text + decoder.decode()) as unknown;
      size += chunk.value.byteLength;
      if (size > MAX_RESPONSE) {
        void reader.cancel().catch(() => {});
        throw new Error("Store feed response exceeded the size limit");
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

const cents = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 2_147_483_647;
const decimalCents = (value: unknown): number =>
  typeof value === "string" && /^\d{1,8}(?:\.\d{1,2})?$/.test(value)
    ? Math.round(Number(value) * 100)
    : NaN;

function price(
  product: Product,
  now: number,
  amount: unknown,
  original: unknown,
  expires?: unknown,
): StorePrice | undefined {
  if (!cents(amount)) return;
  const end = typeof expires === "string" && expires ? Date.parse(expires) : Infinity;
  const until = Math.min(end, now + MINUTES_30);
  if (!(until > now)) return;
  return {
    ...product,
    priceMinor: amount,
    discounted: cents(original) && original > amount,
    validUntil: new Date(until),
  };
}

async function steamPrice(product: Product, now: number, fetcher: typeof fetch) {
  const url = new URL("https://store.steampowered.com/api/appdetails");
  url.search = new URLSearchParams({
    appids: product.offerKey,
    cc: "us",
    filters: "basic,price_overview",
  }).toString();
  const result = record(record(await fetchJson(fetcher, url))[product.offerKey]);
  const data = record(result.data);
  if (
    result.success !== true ||
    data.type !== "game" ||
    String(data.steam_appid) !== product.offerKey
  )
    return;
  const overview = record(data.price_overview);
  if (overview.currency === "USD") return price(product, now, overview.final, overview.initial);
  if (data.is_free === true) return price(product, now, 0, 0);
}

function impactSource(setup: DealFeedEnv, now: number, fetcher: typeof fetch) {
  const {
    IMPACT_ACCOUNT_SID: sid = "",
    IMPACT_AUTH_TOKEN: token,
    IMPACT_HUMBLE_CATALOG_ID: catalog = "",
    IMPACT_HUMBLE_CAMPAIGN_ID: campaign = "",
  } = setup;
  if (
    !/^[A-Za-z0-9]{1,100}$/.test(sid) ||
    !token ||
    !/^\d{1,20}$/.test(catalog) ||
    !/^\d{1,20}$/.test(campaign)
  )
    throw new Error("Humble Impact configuration missing or invalid");
  const base = `https://api.impact.com/Mediapartners/${sid}/Catalogs/${catalog}/Items/`;
  const auth = `Basic ${btoa(`${sid}:${token}`)}`;
  return async (product: Product) => {
    const item = record(await fetchJson(fetcher, new URL(product.offerKey, base), auth));
    if (
      item.Id !== product.offerKey ||
      item.CatalogId !== catalog ||
      item.CampaignId !== campaign ||
      item.StockAvailability !== "InStock" ||
      item.Currency !== "USD" ||
      typeof item.CatalogItemId !== "string" ||
      !merchantKey.test(item.CatalogItemId)
    )
      return;
    const affiliate = humbleImpactUrl(item.Url, product.productUrl, campaign, item.CatalogItemId);
    if (!affiliate) return;
    const offer = price(
      product,
      now,
      decimalCents(item.CurrentPrice),
      decimalCents(item.OriginalPrice),
      item.ExpirationDate,
    );
    return offer && { ...offer, affiliateUrl: affiliate.href };
  };
}

async function twoGamePrices(
  feed: string | undefined,
  mapped: Product[],
  now: number,
  fetcher: typeof fetch,
) {
  const url = merchantHttpsUrl("2game", feed);
  if (!url) throw new Error("2Game feed configuration missing or invalid");
  const items = await fetchJson(fetcher, url);
  if (!Array.isArray(items)) throw new Error("Invalid 2Game feed");
  const byId = new Map(mapped.map((product) => [product.offerKey, product]));
  const offers = new Map<string, StorePrice>();
  for (const row of items) {
    const item = record(row);
    const product = byId.get(String(item.id));
    if (
      !product ||
      item.currency !== "USD" ||
      item.inStock !== true ||
      merchantProductUrl("2game", item.productUrl)?.href !== product.productUrl
    )
      continue;
    const offer = price(product, now, item.priceCents, item.regularPriceCents, item.expiresAt);
    if (offer) offers.set(product.offerKey, offer);
  }
  return [...offers.values()];
}

async function indieGalaPrices(
  setup: DealFeedEnv,
  mapped: Product[],
  now: number,
  fetcher: typeof fetch,
) {
  const base = httpsUrl(setup.GDA_API_URL);
  if (!base || !setup.GDA_API_KEY) throw new Error("IndieGala Game Data API configuration missing");
  const url = new URL("/v1/deals?store=indiegala&region=us&currency=USD&limit=100", base);
  const page = record(await fetchJson(fetcher, url, `Bearer ${setup.GDA_API_KEY}`));
  const items: unknown = page.items;
  if (!Array.isArray(items) || items.length > 100) throw new Error("Invalid IndieGala deals feed");
  const byId = new Map(mapped.map((product) => [product.offerKey, product]));
  const offers = new Map<string, StorePrice>();
  for (const row of items) {
    const item = record(row);
    const productId = item.productId;
    const product = typeof productId === "string" ? byId.get(productId) : undefined;
    const amount = record(item.price);
    if (
      !product ||
      item.store !== "indiegala" ||
      item.region !== "us" ||
      item.status !== "priced" ||
      amount.currency !== "USD" ||
      amount.exponent !== 2 ||
      merchantProductUrl("indiegala", item.storeUrl)?.href !== product.productUrl
    )
      continue;
    const offer = price(product, now, amount.finalMinor, amount.initialMinor);
    if (offer?.discounted) offers.set(product.offerKey, offer);
  }
  return [...offers.values()];
}

export async function fetchStorePrices(
  store: DealStore,
  setup: DealFeedEnv,
  observedAt: Date,
  fetcher: typeof fetch = fetch,
): Promise<StorePrice[]> {
  const mapped = products(setup.DEALS_PRODUCT_MAP, store);
  if (!mapped.length) return [];
  const now = observedAt.getTime();
  if (store === "2game") return twoGamePrices(setup.TWO_GAME_FEED_URL, mapped, now, fetcher);
  if (store === "indiegala") return indieGalaPrices(setup, mapped, now, fetcher);
  const load =
    store === "humble-bundle"
      ? impactSource(setup, now, fetcher)
      : (product: Product) => steamPrice(product, now, fetcher);
  const offers: StorePrice[] = [];
  for (const product of mapped) {
    const offer = await load(product);
    if (offer) offers.push(offer);
  }
  return offers;
}
