import { discordRedirectLocationFor } from "../../../../../../src/auth/discord-redirect";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = ({ request }) =>
  new Response(null, {
    status: 302,
    headers: {
      location: discordRedirectLocationFor(request),
      "cache-control": "no-store, private",
    },
  });

export const HEAD = GET;

export const prerender = false;
export const trailingSlash = "ignore";
