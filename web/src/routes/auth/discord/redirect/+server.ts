import { discordRedirectLocation } from "../../../../../../src/auth/discord-redirect";
import type { RequestHandler } from "./$types";

function decodeQueryPart(raw: string): string {
  const value = raw.replace(/\+/g, " ");
  try {
    return decodeURIComponent(value);
  } catch {
    // Legacy query decoding preserves any run of escapes that cannot decode.
    return value.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run;
      }
    });
  }
}

function firstNext(search: string): string | undefined {
  // Compare decoded keys in order so even an empty first value wins.
  for (const field of search.slice(1).split("&")) {
    const separator = field.indexOf("=");
    const name = separator === -1 ? field : field.slice(0, separator);
    if (decodeQueryPart(name) === "next") {
      return separator === -1 ? "" : decodeQueryPart(field.slice(separator + 1));
    }
  }
}

export const GET: RequestHandler = ({ request }) =>
  new Response(null, {
    status: 302,
    headers: {
      location: discordRedirectLocation(firstNext(new URL(request.url).search)),
      "cache-control": "no-store, private",
    },
  });

export const HEAD = GET;

export const prerender = false;
export const trailingSlash = "ignore";
