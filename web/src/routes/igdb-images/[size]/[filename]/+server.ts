import { waitUntil } from "cloudflare:workers";
import { serveIgdbImage } from "../../../../../../src/games/igdb-images";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = ({ request }) =>
  serveIgdbImage(request, caches.default, waitUntil);

export const HEAD = GET;
