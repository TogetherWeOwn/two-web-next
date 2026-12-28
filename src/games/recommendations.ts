import type { AccountGameLists } from "./account-lists";

type Preferences = Pick<AccountGameLists, "wishlist" | "ignored" | "owned" | "hidden"> & {
  memberId: string;
  authorized: boolean;
};
type CatalogSnapshot = {
  observedAt: Date;
  genres: ReadonlyMap<number, readonly string[]>;
};
type Match = { igdbId: number; sharedGenres: string[] };
type Recommendations =
  | { evidence: "unknown"; matches: [] }
  | { evidence: "complete" | "partial"; observedAt: string; matches: Match[] };

export function recommendGames(
  currentMemberId: string | null,
  preferences: Preferences | null,
  catalog: CatalogSnapshot | null,
): Recommendations | null {
  if (
    !currentMemberId?.trim() ||
    preferences?.memberId !== currentMemberId ||
    preferences.authorized !== true
  )
    return null;

  if (!catalog || !Number.isFinite(catalog.observedAt.getTime())) {
    return { evidence: "unknown", matches: [] };
  }
  const { wishlist, ignored, owned, hidden } = preferences;
  const ownedGames = owned.complete ? owned.games : owned.shown;
  const excluded = new Set(
    [...wishlist, ...ignored, ...ownedGames, ...hidden].map((game) => game.igdbId),
  );
  let partial = !owned.complete;
  const genresFor = (igdbId: number) => {
    const genres = catalog.genres.get(igdbId) ?? [];
    const known = genres.map((genre) => genre.trim()).filter(Boolean);
    if (!known.length || known.length !== genres.length) partial = true;
    return known;
  };
  const wanted = new Set(wishlist.flatMap((game) => genresFor(game.igdbId)));
  if (!wanted.size) return { evidence: "unknown", matches: [] };

  const matches: Match[] = [];
  for (const igdbId of catalog.genres.keys()) {
    if (excluded.has(igdbId)) continue;
    const sharedGenres = [...new Set(genresFor(igdbId).filter((genre) => wanted.has(genre)))];
    if (sharedGenres.length) matches.push({ igdbId, sharedGenres });
  }
  matches.sort((a, b) => b.sharedGenres.length - a.sharedGenres.length || a.igdbId - b.igdbId);
  return {
    evidence: partial ? "partial" : "complete",
    observedAt: catalog.observedAt.toISOString(),
    matches,
  };
}
