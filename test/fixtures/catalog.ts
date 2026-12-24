import { cachedGame } from "./igdb";

export const eightUnlistedPlatforms = [
  "Amiga",
  "Atari 2600",
  "Dreamcast",
  "Game & Watch",
  "Nintendo 64",
  "PlayStation Vita",
  "Sega Saturn",
  "Wii U",
];

export const mixedPlatforms = [
  "Dreamcast",
  "Game & Watch",
  "Nintendo Switch",
  "Wii U",
  "Xbox Series X|S",
];

const bothFlags = { games: "true", deals: "true" };

export const catalogRefusals = [
  ["/games/Bad-Case", bothFlags, "GET"],
  ["/games/two--words", bothFlags, "GET"],
  ["/games/known%2Fanything", bothFlags, "GET"],
  ["/%67ames/known", bothFlags, "GET"],
  [`/games/${"a".repeat(56)}`, bothFlags, "GET"],
  ["/deals/sale", bothFlags, "GET"],
  ["/games/known", undefined, "GET"],
  ["/deals", { deals: "TRUE" }, "GET"],
  ["/deals", bothFlags, "POST"],
  ["/deals.md", undefined, "GET"],
  ["/deals.md/", bothFlags, "GET"],
  ["/deals.md/__data.json", bothFlags, "HEAD"],
  ["/deals%2emd", bothFlags, "GET"],
  ["/deals.md", bothFlags, "POST"],
  ["/games.md", bothFlags, "GET"],
  ["/games/known.md", undefined, "HEAD"],
  ["/games/known.md", { deals: "true" }, "GET"],
  ["/games/known.md", bothFlags, "POST"],
  ["/games/Known.md", bothFlags, "GET"],
  ["/games/two--words.md", bothFlags, "GET"],
  ["/games/%6bnown.md", bothFlags, "GET"],
  ["/games/known%2emd", bothFlags, "GET"],
  ["/games/known%2Fother.md", bothFlags, "GET"],
  ["/%67ames/known.md", bothFlags, "HEAD"],
  ["/games/known.md/", bothFlags, "GET"],
  ["/games/known.md.md", bothFlags, "GET"],
  ["/games/known.md/__data.json", bothFlags, "GET"],
  [`/games/${"a".repeat(56)}.md`, bothFlags, "GET"],
  ["/games", bothFlags, "GET"],
  ["/games", bothFlags, "HEAD"],
  ["/games", { index: "true" }, "GET"],
  ["/games/", { ...bothFlags, index: "true" }, "GET"],
  ["/%67ames", { ...bothFlags, index: "true" }, "GET"],
  ["/games", { ...bothFlags, index: "true" }, "POST"],
  ["/games", { ...bothFlags, index: "true" }, "OPTIONS"],
] as const;

export const enabledCatalogDocuments = [
  ["/games/known-game", { games: "true" }],
  ["/games/known-game.md", { games: "true" }],
  ["/deals", { deals: "true" }],
  ["/deals.md", { deals: "true" }],
  ["/games", { games: "true", index: "true" }],
] as const;

const product = "https://humblebundle.com/store/example-game";
const cover = "https://images.igdb.com/igdb/image/upload/t_cover_big/co1234.jpg";
const cachedCover = "/igdb-images/t_cover_big/co1234.jpg";
const observedAt = "2026-11-29T12:00:00.000Z";
const validUntil = "2026-11-29T12:30:00.000Z";

export const humbleAffiliateConfig = {
  storeKey: "humble-bundle",
  enabled: true,
  network: "humble",
  affiliateTag: "two-store",
  utmTemplate: { utm_source: "two", next: "https://example.org" },
  linkMethod: "param",
  paramName: "partner",
  linkTemplate: null,
  productHosts: ["humblebundle.com", "www.humblebundle.com"],
} as const;

export const affiliateRefusals = [
  ...[
    "https://coupon-links.example/redirect?to=https://www.humblebundle.com/store/example-game",
    "https://www.humblebundle.com.evil.example/store/example-game",
    "https://name@www.humblebundle.com/store/example-game",
    "https://www.humblebundle.com:8443/store/example-game",
    "http://www.humblebundle.com/store/example-game",
    "https://www.humblebundle.com/redirect",
    "https://www.humblebundle.com/store/%2fredirect",
  ].map((url) => [url, humbleAffiliateConfig] as const),
  [product, { ...humbleAffiliateConfig, network: "impact" }],
  [product, { ...humbleAffiliateConfig, enabled: false }],
  [product, { ...humbleAffiliateConfig, affiliateTag: null }],
  [
    "https://2game.com/example-game",
    { ...humbleAffiliateConfig, storeKey: "2game", network: "2game", enabled: false },
  ],
] as const;

const catalogDetails = { ...cachedGame.details, developers: [] };
export const catalogPayloads = [
  {
    load: "gameLoad",
    path: "/games/example-game",
    flag: "IGDB_GAMES_ENABLED",
    row: {
      igdb_id: 42,
      name: "Example Game",
      summary: "A fixture game.",
      cover_url: cover,
      platforms: ["PC (Microsoft Windows)"],
      genres: ["Adventure"],
      release_date: "2025-02-01",
      stale: false,
      details: catalogDetails,
      related: [{ slug: "other-game", name: "Other Game" }],
    },
    expected: {
      name: "Example Game",
      catalogTitle: "Example Game",
      slug: "example-game",
      dealsEnabled: false,
      gamesBrowseHref: null,
      deals: [],
      hasAffiliateLinks: false,
      summary: "A fixture game.",
      coverUrl: cachedCover,
      platforms: ["PC (Microsoft Windows)"],
      genres: ["Adventure"],
      genreLinks: null,
      releaseDate: "2025-02-01",
      details: catalogDetails,
      igdbUrl: "https://www.igdb.com/games/example-game--1",
      community: null,
      steamPopularity: null,
      about:
        "IGDB lists Example Game under Adventure. Listed platforms include PC (Microsoft Windows).",
      crossplay: { href: "/tools/crossplay-checker" },
      related: [{ slug: "other-game", name: "Other Game" }],
      prices: null,
      reviews: null,
      reviewNotice: null,
      upcomingEvents: [],
      search: { title: "Example Game", description: "Example Game · A fixture game." },
    },
  },
  {
    load: "dealsLoad",
    path: "/deals",
    flag: "DEALS_HUB_ENABLED",
    row: {
      ...humbleAffiliateConfig,
      id: "c99c96fe-964e-47d9-946f-bc707eb3e2ba",
      game: "Example Game",
      slug: "example-game",
      cover_url: cover,
      name: "Humble Bundle",
      product_url: product,
      currency: "USD",
      price_minor: 1999,
      historical_low_cents: 999,
      is_historical_low: false,
      observed_at: observedAt,
      valid_until: validUntil,
    },
    expected: {
      gamesEnabled: false,
      gamesBrowseHref: null,
      directory: null,
      filterFresh: null,
      budget: { value: "", invalid: false },
      store: null,
      storeSlug: null,
      freeOnly: false,
      lowOnly: false,
      stores: [
        { slug: "humble", name: "Humble Bundle" },
        { slug: "steam", name: "Steam" },
      ],
      hasAffiliateLinks: true,
      deals: [
        {
          id: "c99c96fe-964e-47d9-946f-bc707eb3e2ba",
          game: "Example Game",
          slug: "example-game",
          coverUrl: cachedCover,
          store: "Humble Bundle",
          href: `${product}?partner=two-store&utm_source=two`,
          sponsored: true,
          price: "USD\u00a019.99",
          amount: 19.99,
          currency: "USD",
          historicalLow: "USD\u00a09.99",
          isHistoricalLow: false,
          observedAt,
          validUntil,
        },
      ],
    },
  },
] as const;
