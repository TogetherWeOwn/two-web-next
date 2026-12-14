import { z } from "zod";
import { networkDestination } from "./affiliate";
import { REGION_BY_CURRENCY, steamAppId } from "./gda-parity";

/** One store offer of one game, as `GET /v1/games/{gameId}/prices?region=…` names it. */
export type OfferSelection = { gameId: string; store: string; productId: string; region: string };
export type OfferState = "free" | "priced" | "missing" | "expired";

export type SelectedOffer = {
  store: string;
  productId: string;
  region: string;
  edition: string | null;
  platform: string | null;
} & (
  | { state: OfferState; price: string | null; checkedAt: string | null }
  | { state: "not_listed"; price: null; checkedAt: null }
);

const money = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/),
  exponent: z.number().int().min(0).max(4),
  finalMinor: z.number().int().min(0),
});
const offer = z.discriminatedUnion("status", [
  z.object({ status: z.literal("priced"), price: money }),
  z.object({ status: z.enum(["no_price", "unavailable", "stale"]), price: z.null() }),
]);
const gamePrices = z.object({
  data: z.object({
    id: z.string(),
    offers: z.array(
      z
        .object({
          store: z.string(),
          productId: z.string(),
          region: z.string(),
          checkedAt: z.string().nullish(),
          // Optional, and a value outside this list is unknown: it never costs the price.
          edition: z.enum(["standard", "deluxe"]).nullish().catch(null),
          platform: z.enum(["pc", "console"]).nullish().catch(null),
        })
        .and(offer),
    ),
  }),
});

const OFFER_PARAM = "offer";
const PLATFORMS: Record<string, string> = { pc: "PC", console: "Console" };
const title = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);
export const platformName = (platform: string) => PLATFORMS[platform] ?? title(platform);

export const offerKey = ({ store, productId }: Pick<OfferSelection, "store" | "productId">) =>
  `${store}:${productId}`;

/** Link to a game page that keeps the visitor's store offer, so a deal never loses its edition. */
export function gameOfferHref(slug: string, selection: Omit<OfferSelection, "gameId">) {
  const params = new URLSearchParams({
    [OFFER_PARAM]: offerKey(selection),
    region: selection.region,
  });
  return `/games/${slug}?${params}`;
}

/** The Steam app a store offer sells, or null for any other store. */
export function dealSteamId(deal: { store: string; href: string }) {
  return deal.store.toLowerCase() === "steam"
    ? steamAppId(networkDestination(deal.href) ?? deal.href)
    : null;
}

/** The offer a listed deal is, when Game Data API can name it, which today is Steam. */
function dealOffer(deal: { store: string; href: string; currency: string }) {
  const productId = dealSteamId(deal);
  const region = REGION_BY_CURRENCY[deal.currency];
  return productId && region ? { store: "steam", productId, region } : null;
}

export function isSameOffer(
  asked: Omit<OfferSelection, "gameId">,
  listed: Omit<OfferSelection, "gameId"> | null,
) {
  return (
    listed !== null &&
    asked.store === listed.store &&
    asked.productId === listed.productId &&
    asked.region === listed.region
  );
}

export const isSameDeal = (
  asked: Omit<OfferSelection, "gameId">,
  deal: { store: string; href: string; currency: string },
) => isSameOffer(asked, dealOffer(deal));

/** A deal's game page, carrying the offer when it can be named. */
export function dealGameHref(deal: {
  slug: string;
  store: string;
  href: string;
  currency: string;
}) {
  const offer = dealOffer(deal);
  return offer ? gameOfferHref(deal.slug, offer) : `/games/${deal.slug}`;
}

/** The store offer a URL asks for, before the page knows which game it is showing. */
export function offerInUrl(url: URL): Omit<OfferSelection, "gameId"> | null {
  const [key, repeat] = url.searchParams.getAll(OFFER_PARAM);
  const region = url.searchParams.get("region");
  const [, store, productId] = (repeat === undefined && key?.match(/^([a-z]+):([\w-]+)$/)) || [];
  return store && productId && region ? { store, productId, region } : null;
}

/** The page's own game decides the game; the URL can only name one of its offers. */
export function offerFromUrl(url: URL, gameId: string): OfferSelection | null {
  const asked = offerInUrl(url);
  return asked && { gameId, ...asked };
}

/**
 * The visitor's offer from one game's prices, matched by store and product, never by name.
 * The game-wide lowest price spans editions, so it is never read here.
 */
export function selectedOffer(body: unknown, selection: OfferSelection): SelectedOffer | null {
  const parsed = gamePrices.safeParse(body);
  if (!parsed.success || parsed.data.data.id !== selection.gameId) return null;
  const matches = parsed.data.data.offers.filter(
    (entry) =>
      entry.store === selection.store &&
      entry.productId === selection.productId &&
      entry.region === selection.region,
  );
  const [entry] = matches;
  const asked = {
    store: selection.store,
    productId: selection.productId,
    region: selection.region,
  };
  if (!entry || matches.length > 1) {
    return {
      ...asked,
      edition: null,
      platform: null,
      state: "not_listed",
      price: null,
      checkedAt: null,
    };
  }
  // Steam sells PC games only, so a listed Steam offer has a platform even when unnamed.
  const platform = entry.platform ?? (selection.store === "steam" ? "pc" : null);
  const base = {
    ...asked,
    edition: entry.edition ? title(entry.edition) : null,
    platform: platform && platformName(platform),
  };
  // A check time that is not a date would break the page's "Checked" line, so only the time is dropped.
  const checkedAt =
    entry.checkedAt && !Number.isNaN(Date.parse(entry.checkedAt)) ? entry.checkedAt : null;
  if (entry.status === "stale") return { ...base, state: "expired", price: null, checkedAt };
  if (entry.status !== "priced") return { ...base, state: "missing", price: null, checkedAt };
  const { currency, exponent, finalMinor } = entry.price;
  if (finalMinor === 0) return { ...base, state: "free", price: null, checkedAt };
  const price = new Intl.NumberFormat("en", {
    style: "currency",
    currency,
    currencyDisplay: "code",
    minimumFractionDigits: exponent,
    maximumFractionDigits: exponent,
  }).format(finalMinor / 10 ** exponent);
  return { ...base, state: "priced", price, checkedAt };
}
