import { env } from "cloudflare:workers";
import { GAMES_QUICK_SEARCH_LIMIT, searchGamesQuick } from "../../../../../src/games/browse";
import { parseGamesQuery } from "../../../../../src/games/browse-filters";
import { catalogDb } from "../../../../../src/games/catalog";
import { gdaClient } from "../../../../../src/games/gda";
import { cachedPublicCatalogRead } from "../../../../../src/games/public-cache";
import { gamesIndexLinked } from "../../../../../src/games/routes";
import { gameExtrasEnabled } from "../../../../../src/games/store-extras";
import type { RequestHandler } from "./$types";

const NO_STORE_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-robots-tag": "noindex, nofollow",
} as const;

const PUBLIC_CACHE_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "public, max-age=30, stale-while-revalidate=60",
  "x-robots-tag": "noindex, nofollow",
} as const;

function jsonReply(body: unknown, status: number, headers: Record<string, string>) {
  return new Response(JSON.stringify(body), { status, headers });
}

export const GET: RequestHandler = async ({ url }) => {
  if (!gamesIndexLinked(env.IGDB_GAMES_ENABLED, env.GAMES_INDEX_ENABLED)) {
    return jsonReply({ error: "not_found" }, 404, NO_STORE_HEADERS);
  }
  const deals = env.DEALS_HUB_ENABLED === "true";
  const filtersOn = env.GAMES_FILTERS_ENABLED === "true";
  const deckAvailable = gameExtrasEnabled(env);

  const rawValues = url.searchParams.getAll("q");
  if (rawValues.length !== 1) {
    return jsonReply({ error: "invalid_query" }, 400, NO_STORE_HEADERS);
  }
  const trimmedQ = (rawValues[0] ?? "").trim();
  if (!trimmedQ) {
    return jsonReply({ error: "invalid_query" }, 400, NO_STORE_HEADERS);
  }

  const normalized = new URLSearchParams();
  normalized.set("q", trimmedQ);
  if (filtersOn) {
    for (const [key, value] of url.searchParams) {
      if (key === "q" || key === "sort" || key === "page" || !value) continue;
      normalized.append(key, value);
    }
  }

  const query = parseGamesQuery(normalized, deals, deckAvailable);
  if (!query || !query.filters.q) {
    return jsonReply({ error: "invalid_query" }, 400, NO_STORE_HEADERS);
  }

  const services = query.filters.subscription;
  const gda = filtersOn ? gdaClient(env, { timeoutMs: 4_000 }) : null;
  let subscriptionIds: number[] | undefined;
  if (services) {
    const memberships = gda
      ? await Promise.all(services.map((service) => gda.subscriptionGameIds(service)))
      : null;
    if (!memberships || memberships.some((result) => !result.ok)) {
      return jsonReply({ error: "subscription_unavailable" }, 503, NO_STORE_HEADERS);
    }
    subscriptionIds = [...new Set(memberships.flatMap((result) => (result.ok ? result.data : [])))];
  }

  const cacheKey = `games:quick-search:${deals ? "1" : "0"}:${deckAvailable ? "1" : "0"}:${new URLSearchParams(query.params).toString().toLowerCase()}`;

  try {
    const read = async () => {
      const db = await catalogDb(env);
      return searchGamesQuick(db, {
        filters: query.filters,
        deals,
        subscriptionIds,
        limit: GAMES_QUICK_SEARCH_LIMIT,
      });
    };
    const body = services
      ? await read()
      : await cachedPublicCatalogRead(env, cacheKey, read, 60_000);
    return jsonReply(body, 200, services ? NO_STORE_HEADERS : PUBLIC_CACHE_HEADERS);
  } catch {
    return jsonReply({ error: "search_unavailable" }, 503, NO_STORE_HEADERS);
  }
};
