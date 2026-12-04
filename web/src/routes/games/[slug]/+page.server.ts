import { error } from "@sveltejs/kit";
import { env, waitUntil } from "cloudflare:workers";
import { alertRequestError } from "../../../../../src/alerts";
import { CROSSPLAY_PATH, crossplayResults } from "../../../../../src/crossplay";
import { catalogDb, loadCatalogGame } from "../../../../../src/games/catalog";
import {
  GAMES_GENRE_PAGES,
  gamesCollectionsOn,
  gamesGenreHref,
} from "../../../../../src/games/collection-pages";
import { gameJsonLd, gameSearchMeta, mergeGameOffers } from "../../../../../src/games/catalog-seo";
import { gdaClient } from "../../../../../src/games/gda";
import { GDA_READ_TIMEOUT_MS, gdaGamePage } from "../../../../../src/games/gda-read";
import {
  gamePriceBlock,
  loadGamePriceInputs,
  priceBlockOffers,
} from "../../../../../src/games/price-block";
import { readGameRankDisplay } from "../../../../../src/games/rank-display";
import { reviewNotice } from "../../../../../src/games/review-view";
import { gameSlugFromPath } from "../../../../../src/games/routes";
import { logFailure, steamStoreExtras, viaDb } from "../../../../../src/games/store-extras";
import { canonicalUrl } from "../../../../../src/seo";
import { steamLinkingOrigin } from "../../../../../src/steam/routes";
import { gameReviewsFor } from "#lib/server/game-reviews.ts";
import type { PageServerLoad } from "./$types";

export const csr = false;
const list = new Intl.ListFormat("en");

export const load: PageServerLoad = async ({ params, url, locals, request, setHeaders }) => {
  const slug = gameSlugFromPath(url.pathname);
  if (!slug || params.slug !== slug || env.IGDB_GAMES_ENABLED !== "true")
    error(404, "Game not found");
  const db = await catalogDb(env);
  const dealsEnabled = env.DEALS_HUB_ENABLED === "true";
  const found = await loadCatalogGame(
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
  if (!found) error(404, "Game not found");
  // The IGDB id joins the Game Data API only; it stays out of the page data.
  const { igdbId, steamAppId, ...local } = found;
  // Only GET pages spend GDA quota or read Steam extras; HEAD and the rest serve the catalog.
  const gda = request.method === "GET" && gdaClient(env, { timeoutMs: GDA_READ_TIMEOUT_MS });
  // Publish snapshots only where members can manage their opt-out.
  const membersVisible = steamLinkingOrigin(env) === url.origin;
  const ranksRead =
    env.GAME_RANKS_ENABLED === "true" ? readGameRankDisplay(db, igdbId, membersVisible) : null;
  const [game, prices, steamStore, ranks] = await Promise.all([
    gda ? gdaGamePage(gda, local, igdbId, slug) : local,
    env.GAME_PRICES_ENABLED === "true"
      ? loadGamePriceInputs(slug).then((inputs) => gamePriceBlock(inputs, Date.now()))
      : null,
    steamAppId && request.method === "GET"
      ? // Cache read only: the jobs Worker refreshes rows. A failed read only hides the section.
        steamStoreExtras(viaDb(db), env, steamAppId).then(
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
  const [crossplay] = crossplayResults(new URLSearchParams({ game: slug })).results;
  const community = membersVisible ? game.community : null;
  if (community || ranks?.community.length) setHeaders({ "cache-control": "no-store" });
  return {
    ...game,
    community,
    ...(ranks && { ranks }),
    ...(steamStore && { steamStore }),
    slug,
    dealsEnabled,
    about,
    // Genres with an indexable landing page link to it while collection pages are on.
    genreLinks: gamesCollectionsOn(env)
      ? genres.map((genre) => ({
          genre,
          href: Object.hasOwn(GAMES_GENRE_PAGES, genre) ? gamesGenreHref(genre) : null,
        }))
      : null,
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
    prices,
    reviews: await gameReviewsFor(request, slug),
    reviewNotice: reviewNotice(url.searchParams.get("review")),
    search: gameSearchMeta(game, mergeGameOffers(deals, priceOffers)),
    jsonLd: gameJsonLd(canonical, game, deals, dealsEnabled, priceOffers),
  };
};
