import { dbFor } from "./admin/db";
import type { Env } from "./env";
import { publicRateLimitResponse } from "./error-responses";
import { sitemapEvents } from "./events/reads";
import { checkPublicReadBudget } from "./events/routes-shared";
import {
  CATALOG_SITEMAP_SIZE,
  countCatalogGames,
  listPublishedGameGenres,
  listVerifiedGameSlugs,
  loadCatalogStoreDeals,
} from "./games/catalog";
import { listGamesIndex } from "./games/browse";
import { GAMES_PRESETS } from "./games/browse-filters";
import {
  GAMES_GENRE_PAGES,
  gamesGenreHref,
  indexedGamesCollections,
} from "./games/collection-pages";
import { gdaClient } from "./games/gda";
import { GDA_READ_TIMEOUT_MS, gdaDeals } from "./games/gda-read";
import { catalogNotFound, gameSlugFromPath } from "./games/routes";
import { robotsTagFor } from "./http/robots";
import {
  buildRobots,
  buildSitemapUrls,
  canonicalUrl,
  crawlableEvents,
  renderSitemap,
  renderSitemapIndex,
  type SitemapUrl,
} from "./seo";

const SEO_CACHE = "public, max-age=3600";
const catalogSitemapPath = "/sitemap_index.xml?catalog=";
declare const __TWO_WEB_1033_COMPAT__: boolean;

const catalogSeoSupported = () =>
  typeof __TWO_WEB_1033_COMPAT__ === "undefined" || !__TWO_WEB_1033_COMPAT__;

async function readSitemapEvents(env: Env) {
  let db;
  try {
    db = await dbFor({ env });
  } catch {
    console.warn("Sitemap events read.", { outcome: "acquire_failed", exception: "ReadFailure" });
    return [];
  }
  if (!db) {
    console.info("Sitemap events read.", { outcome: "no_binding" });
    return [];
  }
  try {
    const rows = await sitemapEvents(db);
    console.info("Sitemap events read.", { outcome: "ok", returned: rows.length });
    return rows;
  } catch {
    console.warn("Sitemap events read.", { outcome: "query_failed", exception: "ReadFailure" });
    return [];
  }
}

function catalogGameSitemapUrls(appUrl: string, rows: { slug: string }[]): SitemapUrl[] {
  return rows.flatMap(({ slug }) => {
    const path = `/games/${slug}`;
    return gameSlugFromPath(path)
      ? [{ loc: canonicalUrl(appUrl, path), changefreq: "weekly", priority: "0.6" }]
      : [];
  });
}

function sitemapXml(xml: string, robots?: string | null): Response {
  const headers = new Headers({
    "content-type": "application/xml; charset=UTF-8",
    "cache-control": SEO_CACHE,
  });
  if (robots) headers.set("X-Robots-Tag", robots);
  return new Response(xml, { headers });
}

async function dealsSitemapUrls(env: Env): Promise<SitemapUrl[]> {
  const urls: SitemapUrl[] = [
    { loc: canonicalUrl(env.APP_URL, "/deals"), changefreq: "daily", priority: "0.7" },
  ];
  try {
    const db = await dbFor({ env });
    if (!db) return urls;
    const stores = await loadCatalogStoreDeals(db);
    const gda = gdaClient(env, { timeoutMs: GDA_READ_TIMEOUT_MS });
    for (const { store, deals } of stores) {
      if (!deals.length || (gda && !(await gdaDeals(gda, deals, "sitemap")).deals.length)) continue;
      urls.push({
        loc: canonicalUrl(env.APP_URL, `/deals?store=${store}`),
        changefreq: "daily",
        priority: "0.6",
      });
    }
  } catch {
    console.warn("Sitemap deal stores read.", { outcome: "read_failed", exception: "ReadFailure" });
  }
  return urls;
}

async function catalogSitemapResponse(request: Request, env: Env, page: "index" | number) {
  const db = await dbFor({ env });
  if (!db) throw new Error("Sitemap catalog DB unavailable");
  const robots = robotsTagFor(env.APP_URL, new URL(request.url).hostname);
  if (page === "index") {
    const gamePages = Math.ceil((await countCatalogGames(db)) / CATALOG_SITEMAP_SIZE);
    if (!gamePages) return catalogNotFound(request);
    const pages = Array.from({ length: gamePages }, (_, i) =>
      canonicalUrl(env.APP_URL, `${catalogSitemapPath}${i + 1}`),
    );
    return sitemapXml(renderSitemapIndex(pages), robots);
  }
  const urls = catalogGameSitemapUrls(env.APP_URL, await listVerifiedGameSlugs(db, page));
  return urls.length ? sitemapXml(renderSitemap(urls), robots) : catalogNotFound(request);
}

// List `/games` and its collections only while the first page has a game.
async function gamesCollectionSitemapUrls(env: Env): Promise<SitemapUrl[]> {
  const collections = indexedGamesCollections(env);
  if (!collections.length) return [];
  try {
    const db = await dbFor({ env });
    if (!db) return [];
    const deals = env.DEALS_HUB_ENABLED === "true";
    const pages = [undefined, ...collections];
    const genreNames = Object.keys(GAMES_GENRE_PAGES);
    const [listed, genres] = await Promise.allSettled([
      Promise.all(
        pages.map(async (preset) => {
          const { sort, filters } = preset ? GAMES_PRESETS[preset] : GAMES_PRESETS.popular;
          const { games } = await listGamesIndex(db, {
            sort,
            page: 1,
            community: false,
            filters: preset ? filters : undefined,
            deals,
          });
          return games.length > 0;
        }),
      ),
      listPublishedGameGenres(db, genreNames),
    ]);
    if (listed.status === "rejected" || genres.status === "rejected") {
      console.warn("Sitemap collections read.", {
        outcome: "read_failed",
        exception: "ReadFailure",
      });
    }
    const urls: SitemapUrl[] = pages.flatMap((preset, i) =>
      listed.status === "fulfilled" && listed.value[i]
        ? [
            {
              loc: canonicalUrl(env.APP_URL, preset ? `/games?preset=${preset}` : "/games"),
              changefreq: "daily",
              priority: preset ? "0.6" : "0.7",
            },
          ]
        : [],
    );
    if (genres.status === "fulfilled") {
      const published = new Set(genres.value.map(({ genre }) => genre));
      for (const genre of genreNames.filter((name) => published.has(name))) {
        urls.push({
          loc: canonicalUrl(env.APP_URL, gamesGenreHref(genre)),
          changefreq: "daily",
          priority: "0.6",
        });
      }
    }
    return urls;
  } catch {
    console.warn("Sitemap collections read.", { outcome: "read_failed", exception: "ReadFailure" });
    return [];
  }
}

export async function sitemapResponse(
  request: Request,
  env: Env,
  requestId: string | undefined,
  kitCatalog = false,
): Promise<Response> {
  const catalogEnabled = kitCatalog && catalogSeoSupported();
  const gamesEnabled = catalogEnabled && env.IGDB_GAMES_ENABLED === "true";
  const [catalogPart, repeat] = kitCatalog
    ? new URL(request.url).searchParams.getAll("catalog")
    : [];
  if (catalogPart !== undefined) {
    if (!gamesEnabled || repeat !== undefined) return catalogNotFound(request);
    if (catalogPart !== "index" && !/^[1-9][0-9]{0,4}$/.test(catalogPart)) {
      return catalogNotFound(request);
    }
    if (Number(catalogPart) > 50_000) return catalogNotFound(request);
  }
  const verdict = await checkPublicReadBudget(request, env);
  if (verdict.limited) {
    return publicRateLimitResponse(request, env.DISCORD_INVITE_URL, requestId, verdict.retryAfter);
  }
  if (catalogPart !== undefined) {
    return await catalogSitemapResponse(
      request,
      env,
      catalogPart === "index" ? "index" : Number(catalogPart),
    );
  }
  // The published-only events read degrades to static entries on database failure.
  const rows = await readSitemapEvents(env);
  const urls = buildSitemapUrls(env.APP_URL, crawlableEvents(rows));
  // HEAD has no sitemap body. Skip the store read and its optional Steam lookups.
  if (request.method === "GET" && catalogEnabled && env.DEALS_HUB_ENABLED === "true") {
    urls.push(...(await dealsSitemapUrls(env)));
  }
  if (catalogEnabled) urls.push(...(await gamesCollectionSitemapUrls(env)));
  if (gamesEnabled) {
    // Keep the existing flat sitemap and its first page of game links for
    // existing crawlers. The catalog index in robots.txt covers every page.
    try {
      const db = await dbFor({ env });
      const games = db
        ? catalogGameSitemapUrls(env.APP_URL, await listVerifiedGameSlugs(db, 1))
        : [];
      if (games.length) {
        if (env.DEALS_HUB_ENABLED === "true") {
          urls.push({
            loc: canonicalUrl(env.APP_URL, "/deals?view=games"),
            changefreq: "weekly",
            priority: "0.6",
          });
        }
        urls.push(...games);
      }
    } catch {
      console.warn("Sitemap games read.", { outcome: "read_failed", exception: "ReadFailure" });
    }
  }
  return sitemapXml(renderSitemap(urls));
}

export function robotsResponse(env: Env, kitCatalog = false): Response {
  const catalog =
    kitCatalog && catalogSeoSupported() && env.IGDB_GAMES_ENABLED === "true"
      ? `Sitemap: ${canonicalUrl(env.APP_URL, `${catalogSitemapPath}index`)}\n`
      : "";
  return new Response(buildRobots(env.APP_URL) + catalog, {
    headers: { "content-type": "text/plain; charset=UTF-8", "cache-control": SEO_CACHE },
  });
}
