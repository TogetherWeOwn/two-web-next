import { error } from "@sveltejs/kit";
import { env, waitUntil } from "cloudflare:workers";
import { alertRequestError } from "../../../../../src/alerts";
import { catalogDb, loadCatalogDeals, loadCatalogGame } from "../../../../../src/games/catalog";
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
  const game = await loadCatalogGame(db, slug, (work) => {
    waitUntil(
      work.catch(() => {
        alertRequestError(new Error("IGDB revalidation enqueue failed"), {
          method: request.method,
          route: "/games/:slug",
          requestId: locals.requestId,
        });
      }),
    );
  });
  if (!game) error(404, "Game not found");
  const dealsEnabled = env.DEALS_HUB_ENABLED === "true";
  const deals = dealsEnabled ? await loadCatalogDeals(db, slug) : [];
  const canonical = canonicalUrl(env.APP_URL, url.pathname);
  return {
    ...game,
    slug,
    dealsEnabled,
    gameDirectoryEnabled: env.KIT_ROUTE_SEO === "true",
    deals,
    hasAffiliateLinks: deals.some((deal) => deal.sponsored),
    canonical,
    jsonLd: gameJsonLd(canonical, game, deals),
  };
};
