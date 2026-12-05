import { safeJsonLd } from "../seo-json-ld";
import type { CatalogDeal, loadCatalogGame } from "./catalog";

type CatalogGame = Omit<
  NonNullable<Awaited<ReturnType<typeof loadCatalogGame>>>,
  "igdbId" | "steamAppId"
>;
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

type SeoOffer = Pick<CatalogDeal, "store" | "amount" | "currency" | "href"> & {
  validUntil?: string | null;
  sponsored?: boolean;
};

// A sponsored offer's href is the raw affiliate URL. The page routes visitors
// through the noindex /deals?out= redirect, so structured data names the
// first-party page instead (or no URL) and never publishes the affiliate link.
function offerNode(offer: SeoOffer, pageUrl: string | null) {
  const url = offer.sponsored ? pageUrl : offer.href;
  return {
    "@type": "Offer",
    seller: { "@type": "Organization", name: offer.store },
    price: offer.amount,
    priceCurrency: offer.currency,
    ...(offer.validUntil
      ? { priceValidUntil: offer.validUntil.slice(0, 10), validThrough: offer.validUntil }
      : {}),
    ...(url ? { url } : {}),
  };
}

function groupOffers<T extends SeoOffer & { slug?: string }>(offers: T[], by: "currency" | "slug") {
  const grouped = new Map<string, [T, ...T[]]>();
  for (const offer of offers) {
    const key = offer[by] ?? "";
    const group = grouped.get(key);
    if (group) group.push(offer);
    else grouped.set(key, [offer]);
  }
  return grouped;
}

function aggregateOffers(offers: SeoOffer[], pageUrl: string | null) {
  const aggregates = Array.from(groupOffers(offers, "currency"), ([currency, priced]) => ({
    "@type": "AggregateOffer",
    priceCurrency: currency,
    lowPrice: Math.min(...priced.map((offer) => offer.amount)),
    highPrice: Math.max(...priced.map((offer) => offer.amount)),
    offerCount: priced.length,
    offers: priced.map((offer) => offerNode(offer, pageUrl)),
  }));
  return aggregates.length === 1 ? aggregates[0] : aggregates;
}

export function mergeGameOffers(offers: CatalogDeal[], priceOffers: SeoOffer[] = []): SeoOffer[] {
  const key = (o: SeoOffer) => `${o.store.toLowerCase()}:${o.currency}`; // API beats same-store deal
  const apiStores = new Set(priceOffers.map(key));
  return [...offers.filter((o) => !apiStores.has(key(o))), ...priceOffers];
}

const DESCRIPTION_MAX = 155;

const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });
const chars = (text: string) => Array.from(graphemes.segment(text), ({ segment }) => segment);

/** Whitespace-collapsed text in at most `max` characters, cut at a word when one is near. */
function clip(text: string, max = DESCRIPTION_MAX) {
  const flat = chars(text.replace(/\s+/g, " ").trim()); // never splits an emoji sequence
  if (flat.length <= max) return flat.join("");
  const cut = flat.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.65 ? cut.slice(0, space) : cut).join("")}…`;
}

/** Search-result title and description: lead with the price when one exists. */
export function gameSearchMeta(game: CatalogGame, offers: SeoOffer[]) {
  const summary = game.summary?.trim();
  const about = summary
    ? `${game.name} · ${summary}`
    : `Find verified store offers and game details for ${game.name} on Together We Own.`;
  const byCurrency = groupOffers(offers, "currency");
  const group =
    byCurrency.get("USD") ?? [...byCurrency.values()].sort((a, b) => b.length - a.length)[0];
  if (!group) return { title: game.name, description: clip(about) };
  const best = group.reduce((low, offer) => (offer.amount < low.amount ? offer : low));
  // "$" only for USD, matching the page's code display elsewhere (CAD 19.99, not $19.99).
  const price = new Intl.NumberFormat("en", {
    style: "currency",
    currency: best.currency,
    currencyDisplay: best.currency === "USD" ? "narrowSymbol" : "code",
    maximumFractionDigits: 4,
  }).format(best.amount);
  const count =
    offers.length === 1 ? "1 verified store offer" : `${offers.length} verified store offers`;
  const offer = ` from ${price} at ${best.store}. Compare ${count}.`;
  return {
    title: `${game.name} price & deals`,
    // A long name gives way so the price, store and offer count always fit.
    description: clip(
      `${clip(game.name, Math.max(20, DESCRIPTION_MAX - chars(offer).length))}${offer}`,
    ),
  };
}

export function gameJsonLd(
  canonical: string,
  game: CatalogGame,
  offers: CatalogDeal[],
  gamesPath: string | null,
  priceOffers: SeoOffer[] = [],
) {
  const allOffers = mergeGameOffers(offers, priceOffers);
  return safeJsonLd({
    "@context": context,
    "@graph": [
      breadcrumbs(canonical, [
        ...(gamesPath ? [{ name: "Games", path: gamesPath }] : []),
        { name: game.name, path: canonical },
      ]),
      {
        // Product makes a priced page eligible for Google product snippets;
        // without offers it would be an invalid Product, so stay VideoGame.
        "@type": allOffers.length ? ["VideoGame", "Product"] : "VideoGame",
        "@id": `${canonical}#game`,
        url: canonical,
        name: game.name,
        ...(game.summary ? { description: game.summary } : {}),
        ...(game.coverUrl ? { image: new URL(game.coverUrl, canonical).href } : {}),
        ...(game.genres.length ? { genre: game.genres } : {}),
        ...(game.platforms.length ? { gamePlatform: game.platforms } : {}),
        ...(game.releaseDate ? { datePublished: game.releaseDate } : {}),
        ...(allOffers.length ? { offers: aggregateOffers(allOffers, canonical) } : {}),
      },
    ],
  });
}

export function dealsJsonLd(
  canonical: string,
  deals: CatalogDeal[],
  gamesEnabled: boolean,
  store?: string,
) {
  const games = groupOffers(deals, "slug");
  const name = store ? `${store} game deals` : "Game deals";
  return safeJsonLd({
    "@context": context,
    "@graph": [
      breadcrumbs(canonical, [
        ...(store ? [{ name: "Game deals", path: "/deals" }] : []),
        { name, path: canonical },
      ]),
      {
        "@type": "CollectionPage",
        url: canonical,
        name,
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
                ...(deal.coverUrl ? { image: new URL(deal.coverUrl, canonical).href } : {}),
                offers: aggregateOffers([deal, ...otherOffers], gamesEnabled ? gameUrl : null),
              },
            };
          }),
        },
      },
    ],
  });
}

export function gamesCollectionJsonLd(
  canonical: string,
  name: string,
  games: { slug: string; name: string; coverUrl: string | null }[],
) {
  return safeJsonLd({
    "@context": context,
    "@graph": [
      breadcrumbs(canonical, [
        { name: "Games", path: "/games" },
        { name, path: canonical },
      ]),
      {
        "@type": "CollectionPage",
        url: canonical,
        name,
        mainEntity: {
          "@type": "ItemList",
          itemListElement: games.map((game, index) => {
            const gameUrl = new URL(`/games/${game.slug}`, canonical).href;
            return {
              "@type": "ListItem",
              position: index + 1,
              item: {
                "@type": "VideoGame",
                "@id": `${gameUrl}#game`,
                url: gameUrl,
                name: game.name,
                ...(game.coverUrl ? { image: new URL(game.coverUrl, canonical).href } : {}),
              },
            };
          }),
        },
      },
    ],
  });
}
