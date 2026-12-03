import { env } from "cloudflare:workers";
import { fetchKitGameReviewQueue } from "../../../../../../src/admin/kit-game-reviews";
import type { RequestHandler } from "./$types";

export const trailingSlash = "ignore";

export const POST: RequestHandler = ({ request, locals }) =>
  fetchKitGameReviewQueue(request, env, locals.requestId!);
