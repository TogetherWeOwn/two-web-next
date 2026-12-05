import { env, waitUntil } from "cloudflare:workers";
import { kitReadinessResponse } from "../../../../src/up-response";
import type { RequestHandler } from "./$types";

export const prerender = false;
export const trailingSlash = "ignore";

export const GET: RequestHandler = ({ request }) => kitReadinessResponse(request, env, waitUntil);
export const HEAD: RequestHandler = async (event) => new Response(null, await GET(event));
