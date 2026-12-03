import { gameReviewEndpoint } from "#lib/server/game-reviews.ts";
import type { RequestHandler } from "./$types";

export const trailingSlash = "ignore";

export const GET: RequestHandler = gameReviewEndpoint;
export const PUT: RequestHandler = gameReviewEndpoint;
export const DELETE: RequestHandler = gameReviewEndpoint;
