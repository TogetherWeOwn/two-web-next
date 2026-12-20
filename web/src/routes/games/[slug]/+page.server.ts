import { error } from "@sveltejs/kit";
import { env, waitUntil } from "cloudflare:workers";
import { dbAndSessionFor, type EnvWithAdminDb } from "../../../../../src/admin/db";
import { alertRequestError } from "../../../../../src/alerts";
import { CROSSPLAY_PATH, crossplayResults } from "../../../../../src/crossplay";
import { databaseUrl } from "../../../../../src/db/connection";
import { listGameUpcoming } from "../../../../../src/events/reads";
import {
  accountGameListsEnabled,
  accountPriceAlertsEnabled,
} from "../../../../../src/games/account-list-route";
import { GAMES_RANK_SORTS } from "../../../../../src/games/browse";
import {
  type CatalogGameMeta,
  catalogDb,
  type LoadedCatalogGame,
  loadCatalogGame,
  recordGamePageViews,
} from "../../../../../src/games/catalog";
import { gameJsonLd, gameSearchMeta, mergeGameOffers } from "../../../../../src/games/catalog-seo";
import { gameGenreLinks } from "../../../../../src/games/collection-pages";
import {
  bufferGamePageView,
  type CachedCatalogEntry,
  type CachedGdaEntry,
  type CachedPublicReviews,
  type CachedUpcomingEvent,
  catalogCacheKey,
  catalogCacheTtlSeconds,
  databaseScopeHash,
  GAME_PAGE_404_CACHE_TTL_SECONDS,
  gdaCacheKey,
  gdaCacheTtlSeconds,
  openGamePageCache,
  readCachedJson,
  serializePublicReviews,
  serializeUpcomingEvents,
  takePendingViews,
  writeCachedJson,
} from "../../../../../src/games/game-page-cache";
import {
  type GdaGamePageResult,
  gdaGamePageWithMeta,
  gdaReadClient,
} from "../../../../../src/games/gda-read";
import { readGroupFeed } from "../../../../../src/games/group-feed";
import { groupOpening } from "../../../../../src/games/group-opening";
import { isSameDeal, isSameOffer, offerInUrl } from "../../../../../src/games/offer-selection";
import { priceBlockOffers } from "../../../../../src/games/price-block";
import { gameReviewsEnabled } from "../../../../../src/games/review-handler";
import { reviewNotice } from "../../../../../src/games/review-view";
import { gameSlugFromPath, gamesBrowseHref } from "../../../../../src/games/routes";
import { gameExtrasEnabled, logFailure } from "../../../../../src/games/store-extras";
import { measureGameDetailPhase } from "../../../../../src/http/request-observation";
import { canonicalUrl } from "../../../../../src/seo";
import { steamLinkingOrigin } from "../../../../../src/steam/routes";
import { gameReviewsFor, verifiedReviewSessionToken } from "#lib/server/game-reviews.ts";
import type { PageServerLoad } from "./$types";

export const csr = false;
const list = new Intl.ListFormat("en");
const rankSortHrefs = new Map<string, string>(
  Object.entries(GAMES_RANK_SORTS).map(([sort, { metric }]) => [metric, `/games?sort=${sort}`]),
);

export const load: PageServerLoad = async ({ params, url, locals, request, setHeaders }) => {
  const slug = gameSlugFromPath(url.pathname);
  if (!slug || params.slug !== slug || env.IGDB_GAMES_ENABLED !== "true")
    error(404, "Game not found");
  const dealsEnabled = env.DEALS_HUB_ENABLED === "true";
  const isGet = request.method === "GET";
  const membersVisible = steamLinkingOrigin(env) === url.origin;
  const includeSteamStore = isGet && gameExtrasEnabled(env);
  const rankScope =
    env.GAME_RANKS_ENABLED === "true" ? (membersVisible ? "community" : "global") : undefined;
  const reviewsEnabled = gameReviewsEnabled(env);
  const injected = Boolean((env as EnvWithAdminDb).ADMIN_DB);
  const dbUrl = !injected ? databaseUrl(env) : undefined;
  const cache = !injected && dbUrl ? await openGamePageCache() : null;
  const version = env.CF_VERSION_METADATA?.id ?? "";
  const dbScope = cache && dbUrl ? await databaseScopeHash(dbUrl) : null;
  const sessionToken =
    reviewsEnabled && request.headers.has("cookie")
      ? await verifiedReviewSessionToken(request)
      : null;
  const bypassCatalogCache = Boolean(url.searchParams.has("review") && sessionToken);
  const background = (work: Promise<unknown>) => {
    waitUntil(
      work.catch(() => {
        alertRequestError(new Error("Game catalog background write failed"), {
          method: request.method,
          route: "/games/:slug",
          requestId: locals.requestId,
        });
      }),
    );
  };

  const catalogKey =
    cache && dbScope
      ? await catalogCacheKey({
          version,
          dbScope,
          origin: url.origin,
          slug,
          dealsEnabled,
          includeSteamStore,
          rankScope: rankScope ?? "none",
          reviewsEnabled,
        })
      : null;

  const catalogResult = await measureGameDetailPhase(request, "catalog", async () => {
    if (catalogKey && !bypassCatalogCache) {
      const hit = await readCachedJson<CachedCatalogEntry>(cache, catalogKey);
      if (hit) {
        if (hit.kind === "missing") {
          return {
            found: null,
            upcomingEventsRead: Promise.resolve<CachedUpcomingEvent[]>([]),
            cachedPublicReviews: null as CachedPublicReviews | null,
            fromCache: true,
            eventsState: null as { failed: boolean } | null,
            db: undefined,
            sessionStore: undefined,
            meta: null as CatalogGameMeta | null,
          };
        }
        if (isGet && dbScope) {
          const flushCount = bufferGamePageView(dbScope, hit.game.igdbId);
          if (flushCount > 0) {
            background(
              catalogDb(env).then((flushDb) =>
                recordGamePageViews(flushDb, hit.game.igdbId, flushCount),
              ),
            );
          }
        }
        return {
          found: hit.game,
          upcomingEventsRead: Promise.resolve(hit.upcomingEvents),
          cachedPublicReviews: hit.publicReviews,
          fromCache: true,
          eventsState: null as { failed: boolean } | null,
          db: undefined,
          sessionStore: undefined,
          meta: null as CatalogGameMeta | null,
        };
      }
    }

    const runCatalogRead = async () => {
      let db;
      let sessionStore;
      if (sessionToken) {
        const pair = await dbAndSessionFor({ env });
        if (!pair.db) throw new Error("Game catalog DB unavailable");
        db = pair.db;
        sessionStore = pair.sessionStore;
      } else {
        db = await catalogDb(env);
      }
      let meta: CatalogGameMeta | null = null;
      const eventsState = { failed: false };
      const upcomingEventsRead = listGameUpcoming(db, slug)
        .then(serializeUpcomingEvents)
        .catch((failure) => {
          eventsState.failed = true;
          logFailure("game_events_read", failure);
          return [] as CachedUpcomingEvent[];
        });
      const found = await loadCatalogGame(db, slug, background, {
        includeOffers: dealsEnabled,
        countView: injected ? isGet : false,
        enqueueHydration: isGet,
        includeSteamStore,
        rankScope,
        onMeta: (readMeta) => {
          meta = readMeta;
        },
      });
      if (found && isGet && !injected) {
        const delta = 1 + (dbScope ? takePendingViews(dbScope, found.igdbId) : 0);
        background(recordGamePageViews(db, found.igdbId, delta));
      }
      return {
        found,
        upcomingEventsRead,
        cachedPublicReviews: null as CachedPublicReviews | null,
        fromCache: false,
        eventsState,
        db,
        sessionStore,
        meta,
      };
    };

    return runCatalogRead();
  });

  if (!catalogResult.found) {
    if (catalogKey && !catalogResult.fromCache && !bypassCatalogCache) {
      const ttl = GAME_PAGE_404_CACHE_TTL_SECONDS;
      writeCachedJson(
        cache,
        catalogKey,
        { kind: "missing", expiresAt: Date.now() + ttl * 1000 } satisfies CachedCatalogEntry,
        ttl,
        background,
      );
    }
    error(404, "Game not found");
  }

  const found: LoadedCatalogGame = catalogResult.found;
  const { igdbId, steamAppId, ranks, steamStore, ...local } = found;
  const gda = isGet && gdaReadClient(env);
  const priceAppId = env.GAME_PRICES_ENABLED === "true" ? steamAppId : null;
  const includeGlobalRank = !!ranks && env.GDA_GLOBAL_RANK_ENABLED === "true";
  const asked = offerInUrl(url);

  const gdaRead = gda
    ? measureGameDetailPhase(request, "game_data", async () => {
        const key =
          cache && env.GDA_API_URL
            ? await gdaCacheKey({
                version,
                gdaApiUrl: env.GDA_API_URL,
                igdbId,
                slug,
                priceAppId,
                includeGlobalRank,
                asked,
                localName: local.name,
                localGenres: local.genres,
                localPlatforms: local.platforms,
                localReleaseDate: local.releaseDate,
                deals: local.deals.map((deal) => ({
                  id: deal.id,
                  store: deal.store,
                  currency: deal.currency,
                  amount: deal.amount,
                  href: deal.href,
                  observedAt: deal.observedAt,
                  validUntil: deal.validUntil,
                  sponsored: deal.sponsored,
                })),
              })
            : null;
        if (key) {
          const hit = await readCachedJson<CachedGdaEntry<GdaGamePageResult<typeof local>>>(
            cache,
            key,
          );
          if (hit) return hit.result;
        }
        const fetchFresh = async () => {
          const { result, meta } = await gdaGamePageWithMeta(
            gda,
            local,
            igdbId,
            slug,
            priceAppId,
            locals.requestId,
            includeGlobalRank,
            asked,
          );
          if (key) {
            const ttl = gdaCacheTtlSeconds(meta);
            if (ttl > 0) {
              writeCachedJson(
                cache,
                key,
                { expiresAt: Date.now() + ttl * 1000, result },
                ttl,
                background,
              );
            }
          }
          return result;
        };
        return fetchFresh();
      })
    : Promise.resolve({
        game: local,
        prices: null,
        blended: null,
        offer: null,
        gameId: undefined,
      });

  const reviewsRead = reviewsEnabled
    ? measureGameDetailPhase(request, "reviews", () =>
        gameReviewsFor(request, slug, {
          db: catalogResult.db,
          sessionStore: catalogResult.sessionStore,
          cachedPublic: catalogResult.cachedPublicReviews,
          sessionToken,
        }),
      )
    : Promise.resolve(null);

  const [{ game, prices, blended, offer, gameId }, upcomingEvents, reviews] = await Promise.all([
    gdaRead,
    catalogResult.upcomingEventsRead,
    reviewsRead,
  ]);

  const degradedCatalog =
    catalogResult.meta?.steamFallback === true || catalogResult.eventsState?.failed === true;
  if (
    catalogKey &&
    !catalogResult.fromCache &&
    !degradedCatalog &&
    (isGet || !catalogResult.meta?.stale)
  ) {
    const ttl = catalogCacheTtlSeconds(catalogResult.meta, found.deals, upcomingEvents);
    if (ttl > 0) {
      const entry: CachedCatalogEntry = {
        kind: "found",
        expiresAt: Date.now() + ttl * 1000,
        game: found,
        upcomingEvents,
        publicReviews: reviews ? serializePublicReviews(reviews) : null,
      };
      writeCachedJson(cache, catalogKey, entry, ttl, background);
    }
  }

  const { deals, genres, details, name, platforms } = game;
  const group =
    offer && gameId
      ? groupOpening(await readGroupFeed(gameId).catch(() => null), gameId, offer, new Date())
      : ({ state: "none" } as const);
  const about = [
    genres.length && `IGDB lists ${name} under ${list.format(genres)}.`,
    details?.developers.length && `${name} was developed by ${list.format(details.developers)}.`,
    platforms.length && `Listed platforms include ${list.format(platforms)}.`,
  ]
    .filter(Boolean)
    .join(" ");
  const priceOffers = priceBlockOffers(prices);
  const canonical = canonicalUrl(env.APP_URL, url.pathname);
  // Beside a selected offer, another offer's price would read as that offer's price.
  const listedDeals = asked ? deals.filter((deal) => isSameDeal(asked, deal)) : deals;
  const listedPrices =
    asked &&
    !(
      prices &&
      isSameOffer(asked, { store: "steam", productId: String(steamAppId), region: prices.region })
    )
      ? null
      : prices;
  const withheld = listedDeals.length < deals.length || listedPrices !== prices;
  const gamesPath =
    env.GAMES_INDEX_ENABLED === "true" ? "/games" : dealsEnabled ? "/deals?view=games" : null;
  const [crossplay] = crossplayResults(new URLSearchParams({ game: slug })).results;
  const community = membersVisible ? game.community : null;
  if (community || ranks?.community.length) setHeaders({ "cache-control": "no-store" });
  const indexEnabled = env.GAMES_INDEX_ENABLED === "true";
  const withSortHref = <Rank extends { key: string }>(rank: Rank) => ({
    ...rank,
    sortHref: indexEnabled ? rankSortHrefs.get(rank.key) : undefined,
  });
  return {
    ...game,
    community,
    ...(ranks && {
      ranks: {
        ...(blended && { blended }),
        global: ranks.global
          .filter((rank) => !blended || rank.key !== "rank_igdb_popularity")
          .map(withSortHref),
        community: ranks.community.map(withSortHref),
      },
    }),
    ...(steamStore && { steamStore }),
    upcomingEvents,
    ...(dealsEnabled &&
      !deals.length &&
      !priceOffers.length &&
      steamAppId && {
        steamFallbackUrl: `https://store.steampowered.com/app/${steamAppId}/`,
      }),
    slug,
    dealsEnabled,
    ...(accountGameListsEnabled(env) && {
      wishlistEnabled: true,
      priceAlertsEnabled: !!steamAppId && accountPriceAlertsEnabled(env),
    }),
    about,
    gamesBrowseHref: gamesBrowseHref(env),
    genreLinks: gameGenreLinks(env, genres, local.genres),
    crossplay: crossplay
      ? {
          href: crossplay.href,
          activity: crossplay.activity,
          pools: crossplay.partyPools,
          note: crossplay.note,
        }
      : { href: CROSSPLAY_PATH },
    deals: listedDeals,
    hasAffiliateLinks: listedDeals.some((deal) => deal.sponsored),
    canonical,
    catalogTitle: local.name,
    prices: listedPrices,
    ...(asked && { selectedOffer: { offer, withheld, group } }),
    reviews,
    reviewNotice: reviewNotice(url.searchParams.get("review")),
    search: gameSearchMeta(game, mergeGameOffers(deals, priceOffers)),
    jsonLd: gameJsonLd(canonical, game, deals, gamesPath, priceOffers),
  };
};
