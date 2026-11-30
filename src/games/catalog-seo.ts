import { safeJsonLd } from "../seo-json-ld";
import type { CatalogDeal } from "./catalog";

const context = "https://schema.org";

function offerNode(offer: CatalogDeal) {
  return {
    "@type": "Offer",
    seller: { "@type": "Organization", name: offer.store },
    price: offer.amount,
    priceCurrency: offer.currency,
    validThrough: offer.validUntil,
    url: offer.href,
  };
}

export function gameJsonLd(
  canonical: string,
  game: {
    name: string;
    summary: string | null;
    coverUrl: string | null;
    genres: string[];
    platforms: string[];
    releaseDate: string | null;
  },
  offers: CatalogDeal[],
) {
  const currency = offers[0]?.currency;
  const priced = offers.filter((offer) => offer.currency === currency);
  return safeJsonLd({
    "@context": context,
    "@type": "VideoGame",
    "@id": canonical,
    url: canonical,
    name: game.name,
    ...(game.summary ? { description: game.summary } : {}),
    ...(game.coverUrl ? { image: game.coverUrl } : {}),
    ...(game.genres.length ? { genre: game.genres } : {}),
    ...(game.platforms.length ? { gamePlatform: game.platforms } : {}),
    ...(game.releaseDate ? { datePublished: game.releaseDate } : {}),
    ...(priced.length
      ? {
          offers: {
            "@type": "AggregateOffer",
            priceCurrency: currency,
            lowPrice: Math.min(...priced.map((offer) => offer.amount)),
            highPrice: Math.max(...priced.map((offer) => offer.amount)),
            offerCount: priced.length,
            offers: priced.map(offerNode),
          },
        }
      : {}),
  });
}

export function dealsJsonLd(canonical: string, deals: CatalogDeal[], gamesEnabled: boolean) {
  return safeJsonLd({
    "@context": context,
    "@type": "CollectionPage",
    url: canonical,
    name: "Game deals",
    mainEntity: {
      "@type": "ItemList",
      itemListElement: deals.map((deal, index) => ({
        "@type": "ListItem",
        position: index + 1,
        item: {
          "@type": "VideoGame",
          name: deal.game,
          ...(gamesEnabled ? { url: new URL(`/games/${deal.slug}`, canonical).href } : {}),
          ...(deal.coverUrl ? { image: deal.coverUrl } : {}),
          offers: offerNode(deal),
        },
      })),
    },
  });
}
