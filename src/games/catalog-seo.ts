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
    // The offer query returns only offers that are valid now.
    availability: "https://schema.org/InStock",
    validThrough: offer.validUntil,
    url: offer.href,
  };
}

function groupOffers(offers: CatalogDeal[], by: "currency" | "slug") {
  const grouped = new Map<string, [CatalogDeal, ...CatalogDeal[]]>();
  for (const offer of offers) {
    const key = offer[by];
    const group = grouped.get(key);
    if (group) group.push(offer);
    else grouped.set(key, [offer]);
  }
  return grouped;
}

function aggregateOffers(offers: CatalogDeal[]) {
  const aggregates = Array.from(groupOffers(offers, "currency"), ([currency, priced]) => ({
    "@type": "AggregateOffer",
    priceCurrency: currency,
    lowPrice: Math.min(...priced.map((offer) => offer.amount)),
    highPrice: Math.max(...priced.map((offer) => offer.amount)),
    offerCount: priced.length,
    offers: priced.map(offerNode),
  }));
  return aggregates.length === 1 ? aggregates[0] : aggregates;
}

export function gameJsonLd(
  canonical: string,
  game: CatalogGame,
  offers: CatalogDeal[],
  dealsEnabled: boolean,
) {
  return safeJsonLd({
    "@context": context,
    "@graph": [
      breadcrumbs(canonical, [
        ...(dealsEnabled ? [{ name: "Games", path: "/deals?view=games" }] : []),
        { name: game.name, path: canonical },
      ]),
      {
        // Product makes a priced page eligible for Google product snippets;
        // without offers it would be an invalid Product, so stay VideoGame.
        "@type": offers.length ? ["VideoGame", "Product"] : "VideoGame",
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
  const games = groupOffers(deals, "slug");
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
