import { env } from "cloudflare:workers";
import { respondToSteamSync } from "../../../../../../src/steam/sync";
import { steamEndpoint } from "#lib/server/steam.ts";
import type { RequestHandler } from "./$types";

const syncFromProfile = steamEndpoint("sync");

export const POST: RequestHandler = (event) =>
  event.url.searchParams.get("from") === "profile"
    ? syncFromProfile(event)
    : respondToSteamSync(event.request, env);
