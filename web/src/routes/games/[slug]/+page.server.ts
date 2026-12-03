import { error } from "@sveltejs/kit";
import { env, waitUntil } from "cloudflare:workers";
import { alertRequestError } from "../../../../../src/alerts";
import { catalogDb, loadCatalogGame } from "../../../../../src/games/catalog";
import { gameJsonLd } from "../../../../../src/games/catalog-seo";
import {
  gamePriceBlock,
  loadGamePriceInputs,
  priceBlockOffers,
} from "../../../../../src/games/price-block";
import { gameSlugFromPath } from "../../../../../src/games/routes";
import { canonicalUrl } from "../../../../../src/seo";
import type { PageServerLoad } from "./$types";

export const csr = false;

export const load: PageServerLoad = async ({ params, url, locals, request }) => {
  const slug = gameSlugFromPath(url.pathname);
  if (!slug || params.slug !== slug || env.IGDB_GAMES_ENABLED !== "true")
    error(404, "Game not found");
  const db = await catalogDb(env);
  const dealsEnabled = env.DEALS_HUB_ENABLED === "true";
  const game = await loadCatalogGame(
    db,
    slug,
    (work) => {
      waitUntil(
        work.catch(() => {
          alertRequestError(new Error("IGDB revalidation enqueue failed"), {
            method: request.method,
            route: "/games/:slug",
            requestId: locals.requestId,
          });
        }),
      );
    },
    dealsEnabled,
  );
  if (!game) error(404, "Game not found");
  const { deals } = game;
  const prices =
    env.GAME_PRICES_ENABLED === "true"
      ? gamePriceBlock(await loadGamePriceInputs(slug), Date.now())
      : null;
  const canonical = canonicalUrl(env.APP_URL, url.pathname);
  return {
    ...game,
    slug,
    dealsEnabled,
    hasAffiliateLinks: deals.some((deal) => deal.sponsored),
    canonical,
    prices,
    jsonLd: gameJsonLd(canonical, game, deals, dealsEnabled, priceBlockOffers(prices)),
  };
};
