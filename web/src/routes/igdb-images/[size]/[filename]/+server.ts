import { waitUntil } from "cloudflare:workers";
import { serveIgdbImage } from "../../../../../../src/games/igdb-images";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = async ({ request }) =>
  serveIgdbImage(request, await caches.open("igdb-images"), waitUntil);

export const HEAD = GET;
