import { expect, it } from "vitest";
import { dealsJsonLd, gameJsonLd } from "../src/games/catalog-seo";
import type { CatalogDeal } from "../src/games/catalog";

const validUntil = "2026-12-08T17:00:00.000Z";
const networkUrl =
  "https://humble.sjv.io/c/5000000/1234/5678?subId1=deal-humble&u=https%3A%2F%2Fwww.humblebundle.com%2Fstore%2Fgame";
const steamUrl = "https://store.steampowered.com/app/620";
const deal = (store: string, amount: number, href: string, sponsored: boolean) =>
  ({
    id: `deal-${store}`,
    game: "Portal 2",
    slug: "portal-2",
    coverUrl: null,
    store,
    href,
    sponsored,
    amount,
    currency: "USD",
    validUntil,
  }) as unknown as CatalogDeal;
const humble = deal("Humble Bundle", 4.99, networkUrl, true);
const steam = deal("Steam", 5.49, steamUrl, false);
const game = JSON.parse('{"name":"Portal 2","genres":[],"platforms":[]}');

type Offer = Record<string, unknown>;
const offersOf = (ld: string, find: (graph: Offer[]) => unknown) => {
  const aggregate = find(JSON.parse(ld)["@graph"]) as { offers: Offer[] };
  return Object.fromEntries(aggregate.offers.map((offer) => [(offer.seller as Offer).name, offer]));
};
const expectSafe = (ld: string) => {
  for (const leak of ["sjv.io", "subId", "humblebundle.com"]) expect(ld).not.toContain(leak);
};
const expectOffer = (offer: Offer, price: number, url: string) =>
  expect(offer).toMatchObject({
    price,
    priceCurrency: "USD",
    validThrough: validUntil,
    availability: "https://schema.org/InStock",
    url,
  });

it("keeps network URLs out of the game page JSON-LD", () => {
  const canonical = "https://two.test/games/portal-2";
  const ld = gameJsonLd(canonical, game, [humble, steam], null);
  expectSafe(ld);
  const offers = offersOf(ld, (graph) => graph[1]?.offers);
  expectOffer(offers["Humble Bundle"] as Offer, 4.99, canonical);
  expectOffer(offers.Steam as Offer, 5.49, steamUrl);
});

it("keeps network URLs out of the deals list JSON-LD, with and without a store filter", () => {
  for (const [canonical, store] of [
    ["https://two.test/deals", undefined],
    ["https://two.test/deals?store=humble", "Humble Bundle"],
  ] as const) {
    const ld = dealsJsonLd(canonical, [humble, steam], true, store);
    expectSafe(ld);
    const offers = offersOf(
      ld,
      (graph) =>
        (graph[1] as { mainEntity: { itemListElement: { item: Offer }[] } }).mainEntity
          .itemListElement[0]?.item.offers,
    );
    expectOffer(offers["Humble Bundle"] as Offer, 4.99, canonical);
    expectOffer(offers.Steam as Offer, 5.49, steamUrl);
  }
});

it("keeps the href of Game Data API price-block offers and still lists availability", () => {
  const apiOffer = {
    store: "GOG",
    amount: 6.99,
    currency: "USD",
    href: "https://www.gog.com/game/portal_2",
    validUntil,
  };
  const ld = gameJsonLd("https://two.test/games/portal-2", game, [], null, [apiOffer]);
  const offers = offersOf(ld, (graph) => graph[1]?.offers);
  expectOffer(offers.GOG as Offer, 6.99, apiOffer.href);
});
