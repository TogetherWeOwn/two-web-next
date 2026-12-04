import { GAME_PICKER_PATH, crossplayResults } from "../../../../../src/crossplay";
import { CROSSPLAY_ORIGIN, canonicalUrl } from "../../../../../src/seo";
import type { PageServerLoad } from "./$types";

export const csr = false;

export const load: PageServerLoad = ({ url, setHeaders }) => {
  const platforms = url.searchParams.get("platforms") === "all" ? "all" : "pc";
  const slug = url.searchParams.get("game");
  const { results } = crossplayResults(new URLSearchParams({ platforms }));
  const games = results.map((game) => ({
    ...game,
    pickerHref: `${GAME_PICKER_PATH}?${new URLSearchParams({ platforms, game: game.slug })}`,
  }));

  setHeaders({ "cache-control": "private, no-store" });
  return {
    platforms,
    isGameLink: slug !== null,
    selected: games.find((game) => game.slug === slug) ?? null,
    games: slug === null ? games : [],
    listHref: `${GAME_PICKER_PATH}?platforms=${platforms}`,
    alternateHref: `${GAME_PICKER_PATH}?platforms=${platforms === "all" ? "pc" : "all"}`,
    canonical: canonicalUrl(CROSSPLAY_ORIGIN, GAME_PICKER_PATH),
  };
};
