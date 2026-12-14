import { z } from "zod";

/** One store offer of one game, as `GET /v1/games/{gameId}/prices?region=…` names it. */
export type OfferSelection = { gameId: string; store: string; productId: string; region: string };
/** The API carries no edition or platform, so the caller supplies them per store offer. */
export type OfferLabels = { edition: string; platform: string };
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
export function gameOfferHref(slug: string, selection: OfferSelection) {
  const params = new URLSearchParams({
    [OFFER_PARAM]: offerKey(selection),
    region: selection.region,
  });
  return `/games/${slug}?${params}`;
}

/** The page's own game decides the game; the URL can only name one of its offers. */
export function offerFromUrl(url: URL, gameId: string): OfferSelection | null {
  const [key, repeat] = url.searchParams.getAll(OFFER_PARAM);
  const region = url.searchParams.get("region");
  const [, store, productId] = (repeat === undefined && key?.match(/^([a-z]+):([\w-]+)$/)) || [];
  return store && productId && region ? { gameId, store, productId, region } : null;
}

/**
 * The visitor's offer from one game's prices, matched by store and product, never by name.
 * The game-wide lowest price spans editions, so it is never read here.
 */
export function selectedOffer(
  body: unknown,
  selection: OfferSelection,
  labels: ReadonlyMap<string, OfferLabels>,
): SelectedOffer | null {
  const parsed = gamePrices.safeParse(body);
  if (!parsed.success || parsed.data.data.id !== selection.gameId) return null;
  const label = labels.get(offerKey(selection));
  const base = {
    store: selection.store,
    productId: selection.productId,
    region: selection.region,
    edition: label ? title(label.edition) : null,
    platform: label ? platformName(label.platform) : null,
  };
  const matches = parsed.data.data.offers.filter(
    (entry) =>
      entry.store === selection.store &&
      entry.productId === selection.productId &&
      entry.region === selection.region,
  );
  const [entry] = matches;
  if (!entry || matches.length > 1) {
    return { ...base, state: "not_listed", price: null, checkedAt: null };
  }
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
