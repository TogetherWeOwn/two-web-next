import { error, redirect } from "@sveltejs/kit";
import { env, waitUntil } from "cloudflare:workers";
import { alertRequestError } from "../../../../../src/alerts";
import { CROSSPLAY_PATH, crossplayResults } from "../../../../../src/crossplay";
import {
  accountGameListsEnabled,
  accountPriceAlertsEnabled,
} from "../../../../../src/games/account-list-route";
import { listGameUpcoming } from "../../../../../src/events/reads";
import { GAMES_RANK_SORTS } from "../../../../../src/games/browse";
import { catalogDb, loadCatalogGame } from "../../../../../src/games/catalog";
import { gameGenreLinks } from "../../../../../src/games/collection-pages";
import { gameJsonLd, gameSearchMeta, mergeGameOffers } from "../../../../../src/games/catalog-seo";
import { gdaGamePage, gdaReadClient } from "../../../../../src/games/gda-read";
import { readGroupFeed } from "../../../../../src/games/group-feed";
import { groupOpening } from "../../../../../src/games/group-opening";
import { guestGameKey } from "../../../../../src/games/guest-games";
import { guestGames, saveResult } from "../../../../../src/games/guest-games-route";
import { gameOfferHref, offerKey } from "../../../../../src/games/offer-link";
import { isSameDeal, isSameOffer, offerInUrl } from "../../../../../src/games/offer-selection";
import { priceBlockOffers } from "../../../../../src/games/price-block";
import { gameReviewsEnabled } from "../../../../../src/games/review-handler";
import { reviewNotice } from "../../../../../src/games/review-view";
import { gameSlugFromPath, gamesBrowseHref } from "../../../../../src/games/routes";
import { gameExtrasEnabled, logFailure } from "../../../../../src/games/store-extras";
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
  const asked = offerInUrl(url);
  const guest =
    accountGameListsEnabled(env) && (await guestGames(request, env.SESSION_SECRET)).games;
  const guestKeys = new Set(guest ? guest.map(guestGameKey) : []);
  const saved = !!asked && guestKeys.has(guestGameKey(asked));
  // The save arrived, so the address to reload or share carries no result.
  if (saved && url.searchParams.has("saved"))
    redirect(303, `${gameOfferHref(slug, asked)}#saved-games`);
  const failed = asked && saveResult(request, url);
  const dealsEnabled = env.DEALS_HUB_ENABLED === "true";
  const isGet = request.method === "GET";
  const membersVisible = steamLinkingOrigin(env) === url.origin;
  const { found, upcomingEventsRead } = await measureGameDetailPhase(
    request,
    "catalog",
    async () => {
      const db = await catalogDb(env);
      const upcomingEventsRead = listGameUpcoming(db, slug).catch((failure) => {
        logFailure("game_events_read", failure);
        return [];
      });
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
        {
          includeCommunityCounts: isGet && membersVisible,
          includeOffers: dealsEnabled,
          countView: isGet,
          enqueueHydration: isGet,
          includeSteamStore: isGet && gameExtrasEnabled(env),
          rankScope:
            env.GAME_RANKS_ENABLED === "true"
              ? membersVisible
                ? "community"
                : "global"
              : undefined,
        },
      );
      return { found, upcomingEventsRead };
    },
  );
  if (!found) error(404, "Game not found");
  const { igdbId, steamAppId, ranks, steamStore, ...local } = found;
  const gda = isGet && gdaReadClient(env);
  const priceAppId = env.GAME_PRICES_ENABLED === "true" ? steamAppId : null;
  const includeGlobalRank = !!ranks && env.GDA_GLOBAL_RANK_ENABLED === "true";
  const [{ game, prices, blended, offer, gameId }, upcomingEvents] = await Promise.all([
    gda
      ? measureGameDetailPhase(request, "game_data", () =>
          gdaGamePage(
            gda,
            local,
            igdbId,
            slug,
            priceAppId,
            locals.requestId,
            includeGlobalRank,
            asked,
          ),
        )
      : { game: local, prices: null, blended: null, offer: null, gameId: undefined },
    upcomingEventsRead,
  ]);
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
  // HEAD skips the counts, so it cannot tell whether the corresponding GET includes them.
  if (community || ranks?.community.length || (membersVisible && request.method === "HEAD"))
    setHeaders({ "cache-control": "no-store" });
  const indexEnabled = env.GAMES_INDEX_ENABLED === "true";
  const savable = asked && offer && gameId && offer.state !== "not_listed";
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
    upcomingEvents: upcomingEvents.map(({ eventKey, title, startsAt, endsAt }) => ({
      eventKey,
      title,
      startsAt: startsAt.toISOString(),
      endsAt: endsAt.toISOString(),
    })),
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
    ...(guest && {
      guest: {
        games: guest,
        persisted: !failed,
        full: failed === "full",
        returnTo: asked ? gameOfferHref(slug, asked) : `/games/${slug}`,
        saved,
        save:
          savable && !saved
            ? {
                offer: offerKey(asked),
                region: asked.region,
                name,
                edition: offer.edition ?? "",
                platform: offer.platform ?? "",
              }
            : null,
      },
    }),
    reviews: gameReviewsEnabled(env)
      ? await measureGameDetailPhase(request, "reviews", () => gameReviewsFor(request, slug))
      : null,
    reviewNotice: reviewNotice(url.searchParams.get("review")),
    search: gameSearchMeta(game, mergeGameOffers(deals, priceOffers)),
    jsonLd: gameJsonLd(canonical, game, deals, gamesPath, priceOffers),
  };
};
