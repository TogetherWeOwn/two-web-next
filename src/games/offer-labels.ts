import type { OfferLabels } from "./offer-selection";

/**
 * Edition and platform per store offer, keyed `store:productId`. Game Data API carries neither,
 * so an offer is named here only once someone has checked it against the store's own listing.
 * No offer has been checked yet, and the page says "Not specified" instead of guessing.
 */
export const OFFER_LABELS: ReadonlyMap<string, OfferLabels> = new Map();
