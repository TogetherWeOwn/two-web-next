import { error, redirect } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import {
  GAMES_INDEX_SORTS,
  type GamesIndexSort,
  listGamesIndex,
} from "../../../../src/games/browse";
import {
  GAMES_FILTER_SORTS,
  GAMES_PRESETS,
  type GamesPreset,
  type GamesQuery,
  parseGamesQuery,
} from "../../../../src/games/browse-filters";
import { catalogDb } from "../../../../src/games/catalog";
import { canonicalUrl } from "../../../../src/seo";
import { steamLinkingOrigin } from "../../../../src/steam/routes";
import type { PageServerLoad } from "./$types";

export const csr = false;

const SORT_LABELS = {
  popular: "Popular",
  release: "Newest",
  name: "A–Z",
  critic: "Critic score",
  soonest: "Releasing soonest",
  price: "Lowest price",
} as const;

const PRESET_LABELS: Record<GamesPreset, string> = {
  popular: "Popular",
  new: "New releases",
  upcoming: "Upcoming",
  "under-5": "Under $5",
  "under-10": "Under $10",
  free: "Free",
  acclaimed: "Acclaimed",
};

// IGDB platform names as the catalog stores them.
const PLATFORMS = [
  ["PC (Microsoft Windows)", "PC"],
  ["Mac", "Mac"],
  ["Linux", "Linux"],
  ["PlayStation 5", "PlayStation 5"],
  ["Xbox Series X|S", "Xbox Series X|S"],
  ["Nintendo Switch", "Nintendo Switch"],
] as const;

function single(url: URL, name: string): string | undefined | null {
  const [value, repeat] = url.searchParams.getAll(name);
  return repeat === undefined ? value : null;
}

const defaultSort = (query?: GamesQuery) =>
  query?.preset ? GAMES_PRESETS[query.preset].sort : "popular";

function gamesIndexHref(sort: GamesIndexSort, page = 1, query?: GamesQuery) {
  const params = new URLSearchParams(query?.params);
  if (sort !== defaultSort(query)) params.set("sort", sort);
  if (page > 1) params.set("page", String(page));
  const search = params.toString();
  return search ? `/games?${search}` : "/games";
}

export const load: PageServerLoad = async ({ url, setHeaders }) => {
  if (env.IGDB_GAMES_ENABLED !== "true" || env.GAMES_INDEX_ENABLED !== "true") {
    error(404, "Games not found");
  }
  const deals = env.DEALS_HUB_ENABLED === "true";
  // Filters stay unparsed until the browse filters launch.
  const filtersOn = env.GAMES_FILTERS_ENABLED === "true";
  if (filtersOn && [...url.searchParams.values()].includes("")) {
    // The filter form submits blank fields; drop them so links stay canonical.
    const kept = [...url.searchParams].filter(([, value]) => value !== "");
    const search = new URLSearchParams(kept).toString();
    redirect(303, search ? `/games?${search}` : "/games");
  }
  const query = filtersOn ? parseGamesQuery(url.searchParams, deals) : undefined;
  const sortParam = single(url, "sort");
  const pageParam = single(url, "page");
  const sort = (sortParam ?? defaultSort(query ?? undefined)) as GamesIndexSort;
  const sorts: readonly GamesIndexSort[] = query
    ? [...GAMES_INDEX_SORTS, ...GAMES_FILTER_SORTS.filter((value) => deals || value !== "price")]
    : GAMES_INDEX_SORTS;
  if (
    query === null ||
    sortParam === null ||
    pageParam === null ||
    !sorts.includes(sort) ||
    (pageParam !== undefined && !/^[1-9][0-9]{0,2}$/.test(pageParam))
  ) {
    error(404, "Games page not found");
  }
  const page = Number(pageParam ?? "1");
  // Publish Community counts only where members can manage their opt-out.
  const community = steamLinkingOrigin(env) === url.origin;
  const { games, hasNext } = await listGamesIndex(await catalogDb(env), {
    sort,
    page,
    community,
    filters: query?.filters,
    deals,
  });
  if (!games.length && page > 1) error(404, "Games page not found");
  if (community) setHeaders({ "cache-control": "no-store" });
  const href = gamesIndexHref(sort, page, query);
  if (!games.length || href !== "/games") setHeaders({ "X-Robots-Tag": "noindex, follow" });
  return {
    games,
    sort,
    page,
    preset: query?.preset ?? null,
    sorts: sorts.map((value) => ({
      value,
      label: SORT_LABELS[value],
      href: gamesIndexHref(value, 1, query),
      current: value === sort,
    })),
    prevHref: page > 1 ? gamesIndexHref(sort, page - 1, query) : null,
    nextHref: hasNext ? gamesIndexHref(sort, page + 1, query) : null,
    canonical: canonicalUrl(env.APP_URL, href),
    filters: query ? filterForm(query, deals, sortParam) : null,
  };
};

function filterForm(query: GamesQuery, deals: boolean, sort: string | undefined) {
  const pairs = query.params as [string, string][];
  const values = (name: string) => pairs.filter(([key]) => key === name).map(([, v]) => v);
  const value = (name: string) => values(name)[0] ?? "";
  const presets = Object.keys(GAMES_PRESETS) as GamesPreset[];
  const platforms = values("platform");
  const known = new Set<string>(PLATFORMS.map(([name]) => name));
  return {
    deals,
    preset: query.preset ?? "",
    sort: sort ?? "",
    presets: presets
      // Popular is the unfiltered default, already the first sort link.
      .filter((preset) => preset !== "popular")
      .filter((preset) => deals || !("deals" in GAMES_PRESETS[preset]))
      .map((preset) => ({
        value: preset,
        label: PRESET_LABELS[preset],
        href: gamesIndexHref(GAMES_PRESETS[preset].sort, 1, {
          preset,
          filters: {},
          params: [["preset", preset]],
        }),
        current: preset === query.preset,
      })),
    priceMin: value("price_min"),
    priceMax: value("price_max"),
    low: value("low") === "1",
    from: value("from"),
    to: value("to"),
    when: value("when"),
    preorder: value("preorder") === "1",
    platforms: [
      ...PLATFORMS.map(([name, label]) => ({ name, label, checked: platforms.includes(name) })),
      ...platforms
        .filter((name) => !known.has(name))
        .map((name) => ({ name, label: name, checked: true })),
    ],
    // Genre, tag, age, critic and time-to-beat links keep their values on submit.
    hidden: pairs.filter(([key]) => ["genre", "tag", "age", "critic", "ttb"].includes(key)),
    active: query.params.length > 0,
  };
}
