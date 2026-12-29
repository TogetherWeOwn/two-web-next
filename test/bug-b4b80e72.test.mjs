import { drizzle } from "drizzle-orm/pg-proxy";
import { beforeAll, expect, it } from "vitest";
import app from "./app";
import { env } from "./helpers/member-data";

async function gameUrls(readUpcoming) {
  const db = drizzle(async (sql) => {
    if (sql.includes("game.release_date > ")) return { rows: await readUpcoming() };
    if (sql.includes("FROM games game")) return { rows: [{ "?column?": 1 }] };
    if (sql.includes("unnest(games.genres)")) return { rows: [{ genre: "Indie" }] };
    if (sql.includes("SELECT slug FROM games")) return { rows: [{ slug: "game-night" }] };
    return { rows: [] };
  });
  const response = await app.request(
    "/sitemap_index.xml",
    {},
    {
      ...env,
      ADMIN_DB: db,
      IGDB_GAMES_ENABLED: "true",
      GAMES_INDEX_ENABLED: "true",
      GAMES_FILTERS_ENABLED: "true",
      GAMES_COLLECTIONS_ENABLED: "true",
    },
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
  const xml = await response.text();
  const urls = Array.from(xml.matchAll(/<loc>([^<]+)<\/loc>/g), (match) => match[1])
    .filter((url) => url.startsWith(`${env.APP_URL}/games`))
    .sort();
  expect(urls).toContain(`${env.APP_URL}/games/game-night`);
  expect(urls).toContain(`${env.APP_URL}/games?genre=Indie`);
  return urls;
}

const expected = [
  "/games",
  "/games/game-night",
  "/games?genre=Indie",
  "/games?preset=acclaimed",
  "/games?preset=new",
].map((path) => env.APP_URL + path);

let emptyUpcoming;
let timedOutUpcoming;

// Keep request and fixture failures outside the expected failure.
beforeAll(async () => {
  emptyUpcoming = await gameUrls(() => []);
  timedOutUpcoming = await gameUrls(() => {
    throw Object.assign(new Error("canceling statement due to statement timeout"), {
      code: "57014",
    });
  });
});

it("lists the game directory and non-empty collections when there are no upcoming games", () => {
  expect(emptyUpcoming).toEqual(expected);
});

it("bug b4b80e72: the sitemap keeps the directory and other collections when the upcoming query times out", () => {
  expect(timedOutUpcoming).toEqual(expected);
});
