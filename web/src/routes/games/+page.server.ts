import { error, redirect } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import {
  GAMES_INDEX_SORTS,
  GAMES_RANK_SORTS,
  type GamesIndexSort,
  type GamesRankSort,
  listGamesIndex,
} from "../../../../src/games/browse";
import {
  GAMES_FILTER_SORTS,
  GAMES_PRESETS,
  type GamesQuery,
  parseGamesQuery,
} from "../../../../src/games/browse-filters";
import { gamesFilterForm, normalizeGamesSearch } from "../../../../src/games/browse-form";
import { catalogDb, lowestGamePrices } from "../../../../src/games/catalog";
import { gamesCollectionJsonLd } from "../../../../src/games/catalog-seo";
import { gamesCollectionFor } from "../../../../src/games/collection-pages";
import { COMMUNITY_RANK_SOURCES } from "../../../../src/games/community-ranks";
import { gdaClient } from "../../../../src/games/gda";
import { GLOBAL_RANK_SOURCES } from "../../../../src/games/global-ranks";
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
  "most-played": "Most played (Global)",
  "most-wanted": "Most wanted (Community)",
} satisfies Record<GamesIndexSort, string>;

function rankSortSource(sort: GamesRankSort) {
  const { label, scope, metric } = GAMES_RANK_SORTS[sort];
  const source: { label: string; source: string; url?: string } =
    scope === "global" ? GLOBAL_RANK_SOURCES[metric] : COMMUNITY_RANK_SOURCES[metric];
  return { label, scope, detail: source.label, source: source.source, url: source.url ?? null };
}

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
  const cleaned = filtersOn ? normalizeGamesSearch(url.searchParams) : null;
  if (cleaned) redirect(303, cleaned);
  const query = filtersOn ? parseGamesQuery(url.searchParams, deals) : undefined;
  const sortParam = single(url, "sort");
  const pageParam = single(url, "page");
  const sort = (sortParam ?? defaultSort(query ?? undefined)) as GamesIndexSort;
  // Publish Community counts and ranks only where members can manage their opt-out.
  const community = steamLinkingOrigin(env) === url.origin;
  const rankSorts =
    env.GAME_RANKS_ENABLED === "true"
      ? (Object.keys(GAMES_RANK_SORTS) as GamesRankSort[]).filter(
          (value) => community || GAMES_RANK_SORTS[value].scope === "global",
        )
      : [];
  const listed = [...GAMES_INDEX_SORTS, ...rankSorts];
  const sorts: readonly GamesIndexSort[] = query
    ? [...listed, ...GAMES_FILTER_SORTS.filter((value) => deals || value !== "price")]
    : listed;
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
  const gda = filtersOn ? gdaClient(env, { timeoutMs: 4_000 }) : null;
  const services = query?.filters.subscription;
  const memberships =
    gda && services
      ? await Promise.all(services.map((service) => gda.subscriptionGameIds(service)))
      : undefined;
  const subscriptionUnavailable =
    !!services && (!memberships || memberships.some((result) => !result.ok));
  const db = subscriptionUnavailable ? null : await catalogDb(env);
  const options = {
    sort,
    page,
    community,
    filters: query?.filters,
    deals,
    subscriptionIds: memberships && [
      ...new Set(memberships.flatMap((result) => (result.ok ? result.data : []))),
    ],
  };
  const { games, hasNext } = db ? await listGamesIndex(db, options) : { games: [], hasNext: false };
  if (!games.length && page > 1 && !subscriptionUnavailable) error(404, "Games page not found");
  const slugs = games.map(({ slug }) => slug);
  const prices = deals && db ? await lowestGamePrices(db, slugs) : null;
  if (community || services) setHeaders({ "cache-control": "no-store" });
  const href = gamesIndexHref(sort, page, query);
  // Only a bare, non-empty collection's first page is a search landing page. Compare the raw
  // query: the canonical href drops tracking parameters, `page=1` and an explicit default sort.
  const collection = games.length ? gamesCollectionFor(env, url.search) : null;
  if (!games.length || (href !== "/games" && !collection)) {
    setHeaders({ "X-Robots-Tag": "noindex, follow" });
  }
  const canonical = canonicalUrl(env.APP_URL, href);
  return {
    games: games.map((game) => ({ ...game, priceUsdCents: prices?.get(game.slug) ?? null })),
    sort,
    page,
    preset: query?.preset ?? null,
    rank: Object.hasOwn(GAMES_RANK_SORTS, sort) ? rankSortSource(sort as GamesRankSort) : null,
    sorts: sorts.map((value) => ({
      value,
      label: SORT_LABELS[value],
      href: gamesIndexHref(value, 1, query),
      current: value === sort,
    })),
    prevHref: page > 1 && !subscriptionUnavailable ? gamesIndexHref(sort, page - 1, query) : null,
    nextHref: hasNext ? gamesIndexHref(sort, page + 1, query) : null,
    canonical,
    filters: query ? gamesFilterForm(query, deals, sort, !!gda || !!services) : null,
    clearSubscriptionHref:
      subscriptionUnavailable && query
        ? gamesIndexHref(sort, 1, {
            ...query,
            params: query.params.filter(([name]) => name !== "subscription"),
          })
        : null,
    collection: collection && {
      ...collection,
      jsonLd: gamesCollectionJsonLd(canonical, collection.title, games),
    },
  };
};
