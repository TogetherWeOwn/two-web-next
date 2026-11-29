import { env, waitUntil } from "cloudflare:workers";
import { readinessResponse } from "../../../../src/up-response";

export const prerender = false;
export const trailingSlash = "ignore";

export const GET = () => readinessResponse(env, waitUntil);
export const HEAD = async () => new Response(null, await GET());
