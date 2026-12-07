import type { Env } from "../env";
import { GAMES_PRESETS, type GamesPreset } from "./browse-filters";

type CollectionPreset = Exclude<GamesPreset, "popular" | "preorders">;

/** Search landing copy for indexed presets. Pre-orders are a browse-only shortcut. */
export const GAMES_COLLECTION_PAGES = {
  new: {
    title: "New game releases",
    description:
      "Games released in the last 90 days, newest first, with genres, platforms and release dates.",
  },
  upcoming: {
    title: "Upcoming games",
    description:
      "Games with a release date still ahead, soonest first, with genres, platforms and release dates.",
  },
  "under-5": {
    title: "Games under $5",
    description:
      "Games with a live offer under $5 from a verified store, cheapest first. Prices are in US dollars; check the offer before you buy.",
  },
  "under-10": {
    title: "Games under $10",
    description:
      "Games with a live offer under $10 from a verified store, cheapest first. Prices are in US dollars; check the offer before you buy.",
  },
  free: {
    title: "Free games",
    description:
      "Games that are free right now from a verified store. Check the offer before you buy.",
  },
  acclaimed: {
    title: "Critically acclaimed games",
    description: "Games with a critic score of 85 or higher, best reviewed first.",
  },
} satisfies Record<CollectionPreset, { title: string; description: string }>;

type CollectionFlags = Pick<
  Env,
  | "IGDB_GAMES_ENABLED"
  | "GAMES_INDEX_ENABLED"
  | "GAMES_FILTERS_ENABLED"
  | "GAMES_COLLECTIONS_ENABLED"
  | "DEALS_HUB_ENABLED"
>;

/** Collection landing pages are live only while every browse flag is on. */
export function gamesCollectionsOn(env: CollectionFlags): boolean {
  return [
    env.IGDB_GAMES_ENABLED,
    env.GAMES_INDEX_ENABLED,
    env.GAMES_FILTERS_ENABLED,
    env.GAMES_COLLECTIONS_ENABLED,
  ].every((flag) => flag === "true");
}

/** Presets whose first page is indexable, or none while any browse flag is off. */
export function indexedGamesCollections(env: CollectionFlags): CollectionPreset[] {
  if (!gamesCollectionsOn(env)) return [];
  const deals = env.DEALS_HUB_ENABLED === "true";
  return (Object.keys(GAMES_COLLECTION_PAGES) as CollectionPreset[]).filter(
    (preset) => deals || !("deals" in GAMES_PRESETS[preset]),
  );
}

/** IGDB genre names, stored verbatim in `games.genres`, mapped to their landing page titles. */
export const GAMES_GENRE_PAGES: Record<string, string> = {
  Adventure: "Adventure games",
  Arcade: "Arcade games",
  "Card & Board Game": "Card and board games",
  Fighting: "Fighting games",
  "Hack and slash/Beat 'em up": "Hack and slash games",
  Indie: "Indie games",
  MOBA: "MOBA games",
  Music: "Music games",
  Pinball: "Pinball games",
  Platform: "Platform games",
  "Point-and-click": "Point-and-click games",
  Puzzle: "Puzzle games",
  "Quiz/Trivia": "Quiz and trivia games",
  Racing: "Racing games",
  "Real Time Strategy (RTS)": "Real-time strategy games",
  "Role-playing (RPG)": "Role-playing games",
  Shooter: "Shooter games",
  Simulator: "Simulation games",
  Sport: "Sports games",
  Strategy: "Strategy games",
  Tactical: "Tactical games",
  "Turn-based strategy (TBS)": "Turn-based strategy games",
  "Visual Novel": "Visual novels",
};

/** The one canonical path of a genre's landing page. */
export const gamesGenreHref = (genre: string) => `/games?${new URLSearchParams({ genre })}`;

/**
 * A game page's shown genres, each with its landing page link while collection pages are on,
 * or null while they are off. Only genres in the game's catalog row link: the landing page
 * filters catalog rows, so a genre only the Game Data API supplies could lead to an empty page.
 */
export function gameGenreLinks(
  env: CollectionFlags,
  shown: readonly string[],
  catalog: readonly string[],
) {
  if (!gamesCollectionsOn(env)) return null;
  return shown.map((genre) => ({
    genre,
    href:
      Object.hasOwn(GAMES_GENRE_PAGES, genre) && catalog.includes(genre)
        ? gamesGenreHref(genre)
        : null,
  }));
}

function genrePage(genre: string) {
  const title = GAMES_GENRE_PAGES[genre] as string;
  return {
    title,
    description: `${title} in the Together We Own catalog, with genres, platforms and release dates.`,
  };
}

/**
 * Landing copy when the raw query is exactly one indexed collection in its canonical
 * encoding (`?preset=<preset>` or `?genre=<IGDB genre>`), else null. Any other parameter,
 * including `page=1` or a tracking parameter, keeps the page generic.
 */
export function gamesCollectionFor(env: CollectionFlags, search: string) {
  if (!gamesCollectionsOn(env)) return null;
  const params = [...new URLSearchParams(search)];
  const [name, value] = params[0] ?? [];
  if (params.length !== 1 || value === undefined || search !== `?${new URLSearchParams(params)}`) {
    return null;
  }
  if (name === "preset") {
    const preset = indexedGamesCollections(env).find((p) => p === value);
    return preset ? GAMES_COLLECTION_PAGES[preset] : null;
  }
  return name === "genre" && Object.hasOwn(GAMES_GENRE_PAGES, value) ? genrePage(value) : null;
}
