export const upstreamGame = {
  id: 1,
  name: " Example Game ",
  slug: "example-game--1",
  cover: { image_id: "abc12" },
  platforms: [{ name: "PC" }],
  first_release_date: 1_700_000_000,
  involved_companies: [{ company: { name: "Example Studio" }, developer: true, publisher: true }],
  release_dates: [
    { platform: { name: "PC" }, release_region: { region: "Worldwide" }, human: "Nov 14, 2023" },
  ],
  age_ratings: [
    {
      organization: { name: "ESRB" },
      rating_category: { rating: "T" },
      rating_content_descriptions: [{ description_type: { name: "Fantasy Violence" } }],
    },
  ],
  websites: [
    { type: { type: "Official" }, url: "https://game.example/" },
    { type: { type: "Official" }, url: "javascript:alert(1)" },
    { type: { type: "official" }, url: "https://username@game.example/" },
  ],
  external_games: [
    {
      external_game_source: { name: "Steam" },
      uid: "42",
      url: "https://store.steampowered.com/app/42/Example/",
    },
    {
      external_game_source: { name: "Steam" },
      uid: "43",
      url: "https://store.steampowered.com/app/99",
    },
  ],
  similar_games: [{ id: 20, name: "Similar Game", slug: "similar-game" }],
};

export const batchResponse = (result: unknown[], id = 1) => [
  { name: "catalog", result },
  { name: "times", result: [{ game_id: id, hastily: 3_600, count: 10 }] },
  {
    name: "editions",
    result: [
      {
        id: 80,
        version_parent: id,
        name: "Example Game Deluxe",
        slug: "example-deluxe",
        version_title: "Deluxe Edition",
      },
    ],
  },
  {
    name: "popularity",
    result: [
      { game_id: id, popularity_type: 1, calculated_at: 1700000000, value: 0.002 },
      { game_id: id, popularity_type: 1, calculated_at: 1699999999, value: 0.003 },
    ],
  },
];

export const upstreamResponse = batchResponse([
  { ...upstreamGame, id: 2, summary: "Unsupported\0text" },
  { ...upstreamGame, id: 3, platforms: [{ name: "\ud800" }] },
  { ...upstreamGame, id: 4, name: "" },
  { ...upstreamGame, id: "missing" },
  upstreamGame,
]);

export const cachedGame = {
  igdb_id: 1,
  name: "Example Game",
  summary: null,
  cover_url: "https://images.igdb.com/igdb/image/upload/t_cover_big/abc12.jpg",
  platforms: ["PC"],
  genres: [],
  release_date: "2023-11-14",
  steam_app_id: 42,
  details: {
    igdbSlug: "example-game--1",
    developers: ["Example Studio"],
    publishers: ["Example Studio"],
    releases: [{ platform: "PC", region: "Worldwide", date: "Nov 14, 2023", status: undefined }],
    franchises: [],
    collections: [],
    ageRatings: [{ organization: "ESRB", rating: "T", descriptors: ["Fantasy Violence"] }],
    modes: [],
    multiplayer: [],
    perspectives: [],
    themes: [],
    keywords: [],
    timeToBeat: { main: 3_600, extras: undefined, completionist: undefined, count: 10 },
    screenshots: [],
    artworks: [],
    videos: [],
    popularity: [{ type: 1 as const, value: 0.002, at: 1700000000 }],
    websites: [{ type: { type: "official" as const }, url: "https://game.example/" }],
    critics: null,
    players: null,
    dlcs: [],
    expansions: [],
    bundles: [],
    editions: [{ id: 80, name: "Deluxe Edition", slug: "example-deluxe" }],
    baseGame: null,
    editionTitle: undefined,
    similar: [{ id: 20, name: "Similar Game", slug: "similar-game" }],
  },
};
