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
  ["/games/known.md", bothFlags, "HEAD"],
] as const;

export const enabledCatalogDocuments = [
  ["/games/known-game", { games: "true" }],
  ["/deals", { deals: "true" }],
] as const;

const product = "https://humblebundle.com/store/example-game";

export const humbleAffiliateConfig = {
  storeKey: "humble-bundle",
  enabled: true,
  network: "humble",
  affiliateTag: "two-store",
  utmTemplate: { utm_source: "two", next: "https://example.org" },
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

export const catalogPayloads = [
  {
    load: "gameLoad",
    path: "/games/example-game",
    flag: "IGDB_GAMES_ENABLED",
    row: { igdb_id: 42, name: "Example Game", summary: "A fixture game.", stale: false },
    expected: { name: "Example Game", summary: "A fixture game." },
  },
  {
    load: "dealsLoad",
    path: "/deals",
    flag: "DEALS_HUB_ENABLED",
    row: {
      ...humbleAffiliateConfig,
      id: "c99c96fe-964e-47d9-946f-bc707eb3e2ba",
      game: "Example Game",
      name: "Humble Bundle",
      product_url: product,
      currency: "USD",
      price_minor: 1999,
    },
    expected: {
      deals: [
        {
          id: "c99c96fe-964e-47d9-946f-bc707eb3e2ba",
          game: "Example Game",
          store: "Humble Bundle",
          href: `${product}?partner=two-store&utm_source=two`,
          price: "USD\u00a019.99",
        },
      ],
    },
  },
] as const;
