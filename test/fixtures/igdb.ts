export const upstreamGame = {
  id: 1,
  name: " Example Game ",
  cover: { image_id: "abc12" },
  platforms: [{ name: "PC" }],
  first_release_date: 1_700_000_000,
};

export const upstreamResponse = [
  {
    name: "catalog",
    result: [
      { ...upstreamGame, id: 2, summary: "Unsupported\0text" },
      { ...upstreamGame, id: 3, platforms: [{ name: "\ud800" }] },
      { ...upstreamGame, id: 4, name: "" },
      { ...upstreamGame, id: "missing" },
      upstreamGame,
    ],
  },
];

export const cachedGame = {
  igdb_id: 1,
  name: "Example Game",
  summary: null,
  cover_url: "https://images.igdb.com/igdb/image/upload/t_cover_big/abc12.jpg",
  platforms: ["PC"],
  genres: [],
  release_date: "2023-11-14",
};
