import { safeNext } from "../join/service";

export function discordRedirectLocation(rawNext: string | undefined): string {
  const next = safeNext(rawNext);
  return next ? `/auth/discord?${new URLSearchParams({ next })}` : "/auth/discord";
}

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

/** First decoded value for `key`, read the way the legacy router reads a query. */
export function firstQueryValue(search: string, key: string): string | undefined {
  // Compare decoded keys in order so even an empty first value wins.
  for (const field of search.slice(1).split("&")) {
    const separator = field.indexOf("=");
    const name = separator === -1 ? field : field.slice(0, separator);
    if (decodeQueryPart(name) === key) {
      return separator === -1 ? "" : decodeQueryPart(field.slice(separator + 1));
    }
  }
}

export function discordRedirectLocationFor(request: Request): string {
  return discordRedirectLocation(firstQueryValue(new URL(request.url).search, "next"));
}
