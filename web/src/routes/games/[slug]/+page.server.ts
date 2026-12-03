import { error } from "@sveltejs/kit";
import { env, waitUntil } from "cloudflare:workers";
import { alertRequestError } from "../../../../../src/alerts";
import { catalogDb, loadCatalogGame } from "../../../../../src/games/catalog";
import { gdaClient } from "../../../../../src/games/gda";
import { shadowParity } from "../../../../../src/games/gda-parity";
import { gameJsonLd } from "../../../../../src/games/catalog-seo";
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
  const found = await loadCatalogGame(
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
  if (!found) error(404, "Game not found");
  // The IGDB id joins shadow parity only; it stays out of the page data.
  const { igdbId, ...game } = found;
  const gda = gdaClient(env);
  if (gda) waitUntil(shadowParity(gda, game.deals, { ...game, igdbId, slug }).catch(() => {}));
  const { deals } = game;
  const canonical = canonicalUrl(env.APP_URL, url.pathname);
  return {
    ...game,
    slug,
    dealsEnabled,
    hasAffiliateLinks: deals.some((deal) => deal.sponsored),
    canonical,
    jsonLd: gameJsonLd(canonical, game, deals, dealsEnabled),
  };
};
