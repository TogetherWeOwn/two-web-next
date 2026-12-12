import type { RequestHandler } from "./$types";
import { honoFetch } from "#lib/server/hono.ts";

export const trailingSlash = "ignore";

export const fallback: RequestHandler = ({ request }) => honoFetch(request);
