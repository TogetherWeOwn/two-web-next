import { dbFor } from "./admin/db";
import type { Env } from "./env";
import { publicRateLimitResponse } from "./error-responses";
import { sitemapEvents } from "./events/reads";
import { checkPublicReadBudget } from "./events/routes-shared";
import { CATALOG_SITEMAP_SIZE, countCatalogGames, listVerifiedGameSlugs } from "./games/catalog";
import { catalogNotFound, gameSlugFromPath } from "./games/routes";
import { robotsTagFor } from "./http/robots";
import { catalogSitemapFromPath } from "./kit-seo-routes";
import {
  buildRobots,
  buildSitemapUrls,
  canonicalUrl,
  crawlableEvents,
  renderSitemap,
  renderSitemapIndex,
  type SitemapUrl,
} from "./seo";

declare const __TWO_WEB_1033_COMPAT__: boolean;

const SEO_CACHE = "public, max-age=3600";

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

function sitemapXml(xml: string, request: Request, env: Env): Response {
  const headers = new Headers({
    "content-type": "application/xml; charset=UTF-8",
    "cache-control": SEO_CACHE,
  });
  const robots = robotsTagFor(env.APP_URL, new URL(request.url).hostname);
  if (robots) headers.set("X-Robots-Tag", robots);
  return new Response(xml, { headers });
}

const usesCatalog = (kitCatalog: boolean) =>
  kitCatalog && !(typeof __TWO_WEB_1033_COMPAT__ !== "undefined" && __TWO_WEB_1033_COMPAT__);

async function catalogSitemapResponse(request: Request, env: Env, page: "index" | number) {
  const db = await dbFor({ env });
  if (!db) throw new Error("Sitemap catalog DB unavailable");
  if (page === "index") {
    const gamePages = Math.ceil((await countCatalogGames(db)) / CATALOG_SITEMAP_SIZE);
    if (!gamePages) return catalogNotFound(request);
    const pages = Array.from({ length: gamePages }, (_, i) =>
      canonicalUrl(env.APP_URL, `/sitemap-games-${i + 1}.xml`),
    );
    return sitemapXml(renderSitemapIndex(pages), request, env);
  }
  const urls = catalogGameSitemapUrls(env.APP_URL, await listVerifiedGameSlugs(db, page));
  return urls.length ? sitemapXml(renderSitemap(urls), request, env) : catalogNotFound(request);
}

export async function sitemapResponse(
  request: Request,
  env: Env,
  requestId: string | undefined,
  kitCatalog = false,
): Promise<Response> {
  const catalogEnabled = usesCatalog(kitCatalog);
  const gamesEnabled = catalogEnabled && env.IGDB_GAMES_ENABLED === "true";
  const child = kitCatalog ? catalogSitemapFromPath(new URL(request.url).pathname) : undefined;
  if (child && !gamesEnabled) return catalogNotFound(request);
  const verdict = await checkPublicReadBudget(request, env);
  if (verdict.limited) {
    return publicRateLimitResponse(request, env.DISCORD_INVITE_URL, requestId, verdict.retryAfter);
  }
  if (child) return await catalogSitemapResponse(request, env, child);
  // The published-only events read degrades to static entries on database failure.
  const rows = await readSitemapEvents(env);
  const urls = buildSitemapUrls(env.APP_URL, crawlableEvents(rows));
  if (catalogEnabled && env.DEALS_HUB_ENABLED === "true") {
    urls.push({ loc: canonicalUrl(env.APP_URL, "/deals"), changefreq: "daily", priority: "0.7" });
  }
  if (gamesEnabled) {
    urls.push({ loc: canonicalUrl(env.APP_URL, "/games"), changefreq: "weekly", priority: "0.6" });
    // Keep the existing flat sitemap and its first page of game links for
    // existing crawlers. The catalog index in robots.txt covers every page.
    try {
      const db = await dbFor({ env });
      if (db) urls.push(...catalogGameSitemapUrls(env.APP_URL, await listVerifiedGameSlugs(db, 1)));
    } catch {
      console.warn("Sitemap games read.", { outcome: "read_failed", exception: "ReadFailure" });
    }
  }
  return sitemapXml(renderSitemap(urls), request, env);
}

export function robotsResponse(env: Env, kitCatalog = false): Response {
  const catalog =
    usesCatalog(kitCatalog) && env.IGDB_GAMES_ENABLED === "true"
      ? `Sitemap: ${canonicalUrl(env.APP_URL, "/sitemap-games.xml")}\n`
      : "";
  return new Response(buildRobots(env.APP_URL) + catalog, {
    headers: { "content-type": "text/plain; charset=UTF-8", "cache-control": SEO_CACHE },
  });
}
