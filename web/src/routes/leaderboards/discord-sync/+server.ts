import { env } from "cloudflare:workers";
import { discordSyncResponse } from "../../../../../src/leaderboards/discord-sync";
import type { RequestHandler } from "./$types";

export const prerender = false;
export const trailingSlash = "ignore";

export const GET: RequestHandler = ({ request }) => discordSyncResponse(request, env);
export const HEAD: RequestHandler = async (event) => new Response(null, await GET(event));
