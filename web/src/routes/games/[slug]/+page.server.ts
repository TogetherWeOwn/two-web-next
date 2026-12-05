import { error } from "@sveltejs/kit";
import { env, waitUntil } from "cloudflare:workers";
import { alertRequestError } from "../../../../../src/alerts";
import { CROSSPLAY_PATH, crossplayResults } from "../../../../../src/crossplay";
import { GAMES_RANK_SORTS } from "../../../../../src/games/browse";
import { catalogDb, loadCatalogGame } from "../../../../../src/games/catalog";
import { gameGenreLinks } from "../../../../../src/games/collection-pages";
import { gameJsonLd, gameSearchMeta, mergeGameOffers } from "../../../../../src/games/catalog-seo";
import { gdaClient } from "../../../../../src/games/gda";
import { GDA_READ_TIMEOUT_MS, gdaGamePage } from "../../../../../src/games/gda-read";
import {
  gamePriceBlock,
  loadGamePriceInputs,
  priceBlockOffers,
} from "../../../../../src/games/price-block";
import { readGameRankDisplay } from "../../../../../src/games/rank-display";
import { gameReviewsEnabled } from "../../../../../src/games/review-handler";
import { reviewNotice } from "../../../../../src/games/review-view";
import { gameSlugFromPath } from "../../../../../src/games/routes";
import {
  gameExtrasEnabled,
  logFailure,
  steamStoreExtras,
  viaDb,
} from "../../../../../src/games/store-extras";
import { measureGameDetailPhase } from "../../../../../src/http/request-observation";
import { canonicalUrl } from "../../../../../src/seo";
import { steamLinkingOrigin } from "../../../../../src/steam/routes";
import { gameReviewsFor } from "#lib/server/game-reviews.ts";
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
  const [db, found] = await measureGameDetailPhase(request, "catalog", async () => {
    const db = await catalogDb(env);
    const game = await loadCatalogGame(
      db,
      slug,
      (work) => {
        waitUntil(
          work.catch(() => {
            alertRequestError(new Error("Game catalog background write failed"), {
              method: request.method,
              route: "/games/:slug",
              requestId: locals.requestId,
            });
          }),
        );
      },
      dealsEnabled,
      request.method === "GET",
    );
    return [db, game] as const;
  });
  if (!found) error(404, "Game not found");
  // The IGDB id joins the Game Data API only; it stays out of the page data.
  const { igdbId, steamAppId, ...local } = found;
  // Only GET pages spend GDA quota or read Steam extras; HEAD and the rest serve the catalog.
  const gda = request.method === "GET" && gdaClient(env, { timeoutMs: GDA_READ_TIMEOUT_MS });
  // Publish snapshots only where members can manage their opt-out.
  const membersVisible = steamLinkingOrigin(env) === url.origin;
  const ranksRead =
    env.GAME_RANKS_ENABLED === "true"
      ? measureGameDetailPhase(request, "ranks", () =>
          readGameRankDisplay(db, igdbId, membersVisible),
        )
      : null;
  const [game, prices, steamStore, ranks] = await Promise.all([
    gda
      ? measureGameDetailPhase(request, "game_data", () => gdaGamePage(gda, local, igdbId, slug))
      : local,
    env.GAME_PRICES_ENABLED === "true"
      ? measureGameDetailPhase(request, "prices", () =>
          loadGamePriceInputs(slug).then((inputs) => gamePriceBlock(inputs, Date.now())),
        )
      : null,
    steamAppId && request.method === "GET" && gameExtrasEnabled(env)
      ? // Cache read only: the jobs Worker refreshes rows. A failed read only hides the section.
        measureGameDetailPhase(request, "steam_cache", () =>
          steamStoreExtras(viaDb(db), env, steamAppId),
        ).then(
          (extras) => extras && { appId: steamAppId, ...extras },
          (failure) => {
            logFailure("steam_read", failure);
            return null;
          },
        )
      : null,
    ranksRead,
  ]);
  const { deals, genres, details, name, platforms } = game;
  const about = [
    genres.length && `IGDB lists ${name} under ${list.format(genres)}.`,
    details?.developers.length && `${name} was developed by ${list.format(details.developers)}.`,
    platforms.length && `Listed platforms include ${list.format(platforms)}.`,
  ]
    .filter(Boolean)
    .join(" ");
  const priceOffers = priceBlockOffers(prices);
  const canonical = canonicalUrl(env.APP_URL, url.pathname);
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
        global: ranks.global.map(withSortHref),
        community: ranks.community.map(withSortHref),
      },
    }),
    ...(steamStore && { steamStore }),
    slug,
    dealsEnabled,
    about,
    genreLinks: gameGenreLinks(env, genres, local.genres),
    crossplay: crossplay
      ? {
          href: crossplay.href,
          activity: crossplay.activity,
          pools: crossplay.partyPools,
          note: crossplay.note,
        }
      : { href: CROSSPLAY_PATH },
    hasAffiliateLinks: deals.some((deal) => deal.sponsored),
    canonical,
    catalogTitle: local.name,
    prices,
    reviews: gameReviewsEnabled(env)
      ? await measureGameDetailPhase(request, "reviews", () => gameReviewsFor(request, slug))
      : null,
    reviewNotice: reviewNotice(url.searchParams.get("review")),
    search: gameSearchMeta(game, mergeGameOffers(deals, priceOffers)),
    jsonLd: gameJsonLd(canonical, game, deals, gamesPath, priceOffers),
  };
};
