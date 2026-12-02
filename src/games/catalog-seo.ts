import { safeJsonLd } from "../seo-json-ld";
import type { CatalogDeal, loadCatalogGame } from "./catalog";

type CatalogGame = NonNullable<Awaited<ReturnType<typeof loadCatalogGame>>>;
const context = "https://schema.org";

function breadcrumbs(canonical: string, trail: { name: string; path: string }[]) {
  return {
    "@type": "BreadcrumbList",
    itemListElement: [{ name: "Home", path: "/" }, ...trail].map(({ name, path }, index) => ({
      "@type": "ListItem",
      position: index + 1,
      name,
      item: new URL(path, canonical).href,
    })),
  };
}

function offerNode(offer: CatalogDeal) {
  return {
    "@type": "Offer",
    seller: { "@type": "Organization", name: offer.store },
    price: offer.amount,
    priceCurrency: offer.currency,
    priceValidUntil: offer.validUntil.slice(0, 10),
    validThrough: offer.validUntil,
    url: offer.href,
  };
}

function aggregateOffers(offers: CatalogDeal[]) {
  const currencies = Map.groupBy(offers, (offer) => offer.currency);
  const aggregates = Array.from(currencies, ([currency, priced]) => ({
    "@type": "AggregateOffer",
    priceCurrency: currency,
    lowPrice: Math.min(...priced.map((offer) => offer.amount)),
    highPrice: Math.max(...priced.map((offer) => offer.amount)),
    offerCount: priced.length,
    offers: priced.map(offerNode),
  }));
  return aggregates.length === 1 ? aggregates[0] : aggregates;
}

export function gameJsonLd(canonical: string, game: CatalogGame, offers: CatalogDeal[]) {
  return safeJsonLd({
    "@context": context,
    "@graph": [
      breadcrumbs(canonical, [
        { name: "Games", path: "/games" },
        { name: game.name, path: canonical },
      ]),
      {
        "@type": "VideoGame",
        "@id": `${canonical}#game`,
        url: canonical,
        name: game.name,
        ...(game.summary ? { description: game.summary } : {}),
        ...(game.coverUrl ? { image: game.coverUrl } : {}),
        ...(game.genres.length ? { genre: game.genres } : {}),
        ...(game.platforms.length ? { gamePlatform: game.platforms } : {}),
        ...(game.releaseDate ? { datePublished: game.releaseDate } : {}),
        ...(offers.length ? { offers: aggregateOffers(offers) } : {}),
      },
    ],
  });
}

export function dealsJsonLd(canonical: string, deals: CatalogDeal[], gamesEnabled: boolean) {
  const games = Map.groupBy(deals, (deal) => deal.slug);
  return safeJsonLd({
    "@context": context,
    "@graph": [
      breadcrumbs(canonical, [{ name: "Game deals", path: canonical }]),
      {
        "@type": "CollectionPage",
        url: canonical,
        name: "Game deals",
        mainEntity: {
          "@type": "ItemList",
          itemListElement: Array.from(games.values(), ([deal, ...otherOffers], index) => {
            const gameUrl = new URL(`/games/${deal.slug}`, canonical).href;
            return {
              "@type": "ListItem",
              position: index + 1,
              item: {
                "@type": "VideoGame",
                name: deal.game,
                ...(gamesEnabled ? { "@id": `${gameUrl}#game`, url: gameUrl } : {}),
                ...(deal.coverUrl ? { image: deal.coverUrl } : {}),
                offers: aggregateOffers([deal, ...otherOffers]),
              },
            };
          }),
        },
      },
    ],
  });
}
