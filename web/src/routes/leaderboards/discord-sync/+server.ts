import { env } from "cloudflare:workers";
import { discordSyncResponse } from "../../../../../src/leaderboards/discord-sync";

export const prerender = false;
export const trailingSlash = "ignore";

export const GET = () => discordSyncResponse(env);
export const HEAD = async () => new Response(null, await GET());
