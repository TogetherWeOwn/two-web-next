import { error } from "@sveltejs/kit";
import { env, waitUntil } from "cloudflare:workers";
import { alertRequestError } from "../../../../../src/alerts";
import { catalogDb, loadCatalogGame } from "../../../../../src/games/catalog";
import { gameSlugFromPath } from "../../../../../src/games/routes";
import { canonicalUrl } from "../../../../../src/seo";
import type { PageServerLoad } from "./$types";

export const csr = false;

export const load: PageServerLoad = async ({ params, url, locals, request }) => {
  const slug = gameSlugFromPath(url.pathname);
  if (!slug || params.slug !== slug || env.IGDB_GAMES_ENABLED !== "true")
    error(404, "Game not found");
  const game = await loadCatalogGame(await catalogDb(env), slug, (work) => {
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
  return { ...game, canonical: canonicalUrl(env.APP_URL, url.pathname) };
};
