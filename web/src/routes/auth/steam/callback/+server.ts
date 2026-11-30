import { steamEndpoint } from "#lib/server/steam.ts";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = steamEndpoint("callback");
