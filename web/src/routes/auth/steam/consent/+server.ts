import { steamEndpoint } from "#lib/server/steam.ts";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = steamEndpoint("consent");
