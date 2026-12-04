import { error } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import { catalogDb, publishedGameTitle } from "../../../../../../src/games/catalog";
import { catalogNotFound, gameShareSlugFromPath } from "../../../../../../src/games/routes";
import { renderGameShareImage } from "#lib/server/game-share-image.ts";
import shareFont from "#lib/server/mona-sans-semibold.ttf?url&no-inline";
import { read } from "$app/server";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = async ({ params, request }) => {
  const slug = gameShareSlugFromPath(new URL(request.url).pathname);
  if (!slug || slug !== params.slug || env.IGDB_GAMES_ENABLED !== "true")
    return catalogNotFound(request);
  const title = await publishedGameTitle(await catalogDb(env), slug);
  if (!title) return catalogNotFound(request);
  if (!env.ASSETS) error(503, "Game share assets unavailable");
  return new Response(
    request.method === "HEAD"
      ? null
      : await renderGameShareImage(title, env.ASSETS, env.APP_URL, () =>
          read(shareFont).arrayBuffer(),
        ),
    {
      headers: { "Content-Type": "image/png", "Cache-Control": "no-store" },
    },
  );
};

export const HEAD = GET;
