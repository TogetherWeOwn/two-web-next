import { offerKey } from "../../src/games/offer-selection";
import examples from "../fixtures/two/examples.json";

const offers = [...examples.match, examples.alert];

type Prices = {
  data: { id: string; offers: { store: string; productId: string; region: string }[] };
};

/**
 * Game Data API's edition and platform on a recorded price response, which predates them. A1 names
 * an offer by game, store, product and region; any other offer is left as recorded.
 */
export function withA1Identity(body: unknown) {
  const { data } = body as Prices;
  return {
    data: {
      ...data,
      offers: data.offers.map((offer) => {
        const a1 = offers.find(
          (s) =>
            s.gameId === data.id &&
            offerKey(s) === offerKey(offer) &&
            s.region === offer.region,
        );
        return a1 ? { ...offer, edition: a1.edition, platform: a1.platform } : offer;
      }),
    },
  };
}
