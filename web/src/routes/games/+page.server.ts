import { error, redirect } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import type { Db } from "../../../../src/db";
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
  parseGamesQuery,
} from "../../../../src/games/browse-filters";
import {
  defaultGamesSort,
  gamesFilterForm,
  gamesIndexHref,
  gamesTitleSearch,
  normalizeGamesSearch,
} from "../../../../src/games/browse-form";
import {
  catalogDb,
  listPublishedGameThemes,
  loadCatalogDeals,
} from "../../../../src/games/catalog";
import { gamesCollectionJsonLd } from "../../../../src/games/catalog-seo";
import { gamesCollectionFor } from "../../../../src/games/collection-pages";
import { COMMUNITY_RANK_SOURCES } from "../../../../src/games/community-ranks";
import { gdaClient } from "../../../../src/games/gda";
import { discoveryDealCards, gdaReadClient } from "../../../../src/games/gda-read";
import { GLOBAL_RANK_SOURCES } from "../../../../src/games/global-ranks";
import { cachedPublicCatalogRead } from "../../../../src/games/public-cache";
import { gamesIndexLinked } from "../../../../src/games/routes";
import { gameExtrasEnabled } from "../../../../src/games/store-extras";
import { observeGamesBrowse } from "../../../../src/http/request-observation";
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
  "top-sellers": "Top sellers (Global)",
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

async function readDiscoverySection<T>(section: string, read: Promise<T[]>): Promise<T[]> {
  try {
    return await read;
  } catch {
    console.warn({ event: "games_discovery_unavailable", section });
    return [];
  }
}

async function gamesDiscovery(getDb: () => Promise<Db>, deals: boolean) {
  const db = await getDb();
  const client = deals ? gdaReadClient(env) : null;
  const releasePreview = (preset: "upcoming" | "new") =>
    readDiscoverySection(
      preset,
      listGamesIndex(db, { ...GAMES_PRESETS[preset], page: 1, community: false }).then(
        ({ games }) => games.slice(0, 4),
      ),
    );
  const [upcoming, recent, offers] = await Promise.all([
    releasePreview("upcoming"),
    releasePreview("new"),
    client
      ? readDiscoverySection(
          "offers",
          loadCatalogDeals(db, undefined, "steam").then((local) =>
            discoveryDealCards(client, local),
          ),
        )
      : [],
  ]);
  const paid = offers.filter((offer) => !offer.free);
  return {
    featured: paid[0] ?? null,
    best: paid.slice(1, 5),
    lows: paid.filter((offer) => offer.recentLow).slice(0, 4),
    upcoming,
    recent,
    free: offers.filter((offer) => offer.free).slice(0, 4),
  };
}

export const load = (async ({ request, url, setHeaders }) => {
  if (!gamesIndexLinked(env.IGDB_GAMES_ENABLED, env.GAMES_INDEX_ENABLED)) {
    error(404, "Games not found");
  }
  const deals = env.DEALS_HUB_ENABLED === "true";
  const filtersOn = env.GAMES_FILTERS_ENABLED === "true";
  const deckAvailable = gameExtrasEnabled(env);
  const search = filtersOn
    ? url.searchParams
    : new URLSearchParams(
        [...url.searchParams].filter(([key]) => key === "q" || key === "sort" || key === "page"),
      );
  const cleaned = normalizeGamesSearch(search);
  if (cleaned) redirect(303, cleaned);
  const query = parseGamesQuery(search, deals, deckAvailable);
  const sortParam = single(url, "sort");
  const pageParam = single(url, "page");
  const sort = (sortParam ?? defaultGamesSort(query ?? undefined)) as GamesIndexSort;
  const community = steamLinkingOrigin(env) === url.origin;
  const rankSorts =
    env.GAME_RANKS_ENABLED === "true"
      ? (Object.keys(GAMES_RANK_SORTS) as GamesRankSort[]).filter(
          (value) => community || GAMES_RANK_SORTS[value].scope === "global",
        )
      : [];
  const listed = [...GAMES_INDEX_SORTS, ...rankSorts];
  const sorts: readonly GamesIndexSort[] = filtersOn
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
  const href = gamesIndexHref(sort, page, query);
  const gda = filtersOn ? gdaClient(env, { timeoutMs: 4_000 }) : null;
  const services = query.filters.subscription;
  const memberships =
    gda && services
      ? await Promise.all(services.map((service) => gda.subscriptionGameIds(service)))
      : undefined;
  const subscriptionUnavailable =
    !!services && (!memberships || memberships.some((result) => !result.ok));
  const options = {
    sort,
    page,
    community,
    filters: query.filters,
    deals,
    includeCardPrices: true,
    subscriptionIds: memberships && [
      ...new Set(memberships.flatMap((result) => (result.ok ? result.data : []))),
    ],
  };

  let sharedDb: Promise<Db> | null = null;
  const getDb = () => (sharedDb ??= catalogDb(env));
  const isBaseBrowse =
    !subscriptionUnavailable && filtersOn && href === "/games" && !sortParam && !pageParam;

  // Started before the observed read so a slow Game Data API does not skew browse timings.
  const discoveryRead = isBaseBrowse
    ? cachedPublicCatalogRead(env, `games:discovery:${deals ? "1" : "0"}`, () =>
        gamesDiscovery(getDb, deals),
      ).catch(() => null)
    : null;

  const { games, hasNext, themes } = subscriptionUnavailable
    ? { games: [], hasNext: false, themes: [] as string[] }
    : await observeGamesBrowse(request, async () => {
        const readIndex = async () => {
          const db = await getDb();
          return listGamesIndex(db, options);
        };
        const readThemes = async () => {
          const db = await getDb();
          return listPublishedGameThemes(db);
        };
        const [index, themes] = await Promise.all([
          !community && !services && isBaseBrowse
            ? cachedPublicCatalogRead(env, `games:index:default:${deals ? "1" : "0"}`, readIndex)
            : readIndex(),
          filtersOn
            ? cachedPublicCatalogRead(env, "games:published-themes", readThemes)
            : ([] as string[]),
        ]);
        return { ...index, themes };
      });
  const discovery = await discoveryRead;
  if (!games.length && page > 1 && !subscriptionUnavailable) error(404, "Games page not found");
  if (community || services) setHeaders({ "cache-control": "no-store" });
  const collection = games.length ? gamesCollectionFor(env, url.search) : null;
  if (!games.length || (href !== "/games" && !collection)) {
    setHeaders({ "X-Robots-Tag": "noindex, follow" });
  }
  const canonical = canonicalUrl(env.APP_URL, href);
  return {
    games,
    discovery,
    sort,
    page,
    titleSearch: gamesTitleSearch(sort, query),
    preset: query.preset ?? null,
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
    filters: filtersOn
      ? gamesFilterForm(query, deals, sort, themes, !!gda || !!services, deckAvailable)
      : null,
    clearSubscriptionHref: subscriptionUnavailable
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
}) satisfies PageServerLoad;
