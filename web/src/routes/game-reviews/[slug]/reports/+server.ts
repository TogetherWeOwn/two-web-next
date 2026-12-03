import { gameReviewEndpoint } from "#lib/server/game-reviews.ts";
import type { RequestHandler } from "./$types";

export const trailingSlash = "ignore";

export const POST: RequestHandler = gameReviewEndpoint;
