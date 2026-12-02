import { env } from "cloudflare:workers";
import { sponsoredDealResponse } from "../../../../../../../src/games/sponsored-deal";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = ({ request }) => sponsoredDealResponse(request, env);
