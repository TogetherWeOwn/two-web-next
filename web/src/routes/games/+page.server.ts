import { error } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import {
  GAMES_INDEX_SORTS,
  type GamesIndexSort,
  listGamesIndex,
} from "../../../../src/games/browse";
import { catalogDb } from "../../../../src/games/catalog";
import { canonicalUrl } from "../../../../src/seo";
import { steamLinkingOrigin } from "../../../../src/steam/routes";
import type { PageServerLoad } from "./$types";

export const csr = false;

const SORT_LABELS = { popular: "Popular", release: "Newest", name: "A–Z" } as const;

function single(url: URL, name: string): string | undefined | null {
  const [value, repeat] = url.searchParams.getAll(name);
  return repeat === undefined ? value : null;
}

function gamesIndexHref(sort: GamesIndexSort, page = 1) {
  const params = new URLSearchParams();
  if (sort !== "popular") params.set("sort", sort);
  if (page > 1) params.set("page", String(page));
  const query = params.toString();
  return query ? `/games?${query}` : "/games";
}

export const load: PageServerLoad = async ({ url, setHeaders }) => {
  if (env.IGDB_GAMES_ENABLED !== "true" || env.GAMES_INDEX_ENABLED !== "true") {
    error(404, "Games not found");
  }
  const sortParam = single(url, "sort");
  const pageParam = single(url, "page");
  const sort = (sortParam ?? "popular") as GamesIndexSort;
  if (
    sortParam === null ||
    pageParam === null ||
    !GAMES_INDEX_SORTS.includes(sort) ||
    (pageParam !== undefined && !/^[1-9][0-9]{0,2}$/.test(pageParam))
  ) {
    error(404, "Games page not found");
  }
  const page = Number(pageParam ?? "1");
  // Publish Community counts only where members can manage their opt-out.
  const community = steamLinkingOrigin(env) === url.origin;
  const { games, hasNext } = await listGamesIndex(await catalogDb(env), { sort, page, community });
  if (!games.length && page > 1) error(404, "Games page not found");
  if (community) setHeaders({ "cache-control": "no-store" });
  if (!games.length || sort !== "popular" || page > 1)
    setHeaders({ "X-Robots-Tag": "noindex, follow" });
  return {
    games,
    sort,
    page,
    sorts: GAMES_INDEX_SORTS.map((value) => ({
      value,
      label: SORT_LABELS[value],
      href: gamesIndexHref(value),
      current: value === sort,
    })),
    prevHref: page > 1 ? gamesIndexHref(sort, page - 1) : null,
    nextHref: hasNext ? gamesIndexHref(sort, page + 1) : null,
    canonical: canonicalUrl(env.APP_URL, gamesIndexHref(sort, page)),
  };
};
