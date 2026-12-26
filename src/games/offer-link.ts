import type { OfferSelection } from "./offer-selection";

// GuestGameList.svelte imports this, so this file must not import a package or server code.
export const OFFER_PARAM = "offer";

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
