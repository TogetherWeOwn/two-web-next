import { waitUntil } from "cloudflare:workers";
import { serveIgdbImage } from "../../../../../../src/games/igdb-image-proxy";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = async ({ request }) =>
  serveIgdbImage(request, () => caches.open("igdb-images"), waitUntil);

export const HEAD = GET;
