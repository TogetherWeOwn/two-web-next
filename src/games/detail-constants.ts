// The game page's Svelte components import these, so this file must not import server code.
export const MAX_DLC = 200;

export const IGDB_POPULARITY_LABELS = {
  1: "Visit index",
  2: "Want-to-play index",
  3: "Playing index",
  4: "Played index",
  5: "Steam 24h peak (via IGDB)",
} as const;
