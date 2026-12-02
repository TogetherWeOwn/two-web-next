import { dbFor } from "./admin/db";
import type { Env } from "./env";
import { publicRateLimitResponse } from "./error-responses";
import { sitemapEvents } from "./events/reads";
import { checkPublicReadBudget } from "./events/routes-shared";
import { listVerifiedGameSlugs } from "./games/catalog";
import { gameSlugFromPath } from "./games/routes";
import { buildRobots, buildSitemapUrls, canonicalUrl, crawlableEvents, renderSitemap } from "./seo";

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

async function readSitemapGames(env: Env) {
  try {
    const db = await dbFor({ env });
    return db ? await listVerifiedGameSlugs(db) : [];
  } catch {
    console.warn("Sitemap games read.", { outcome: "read_failed", exception: "ReadFailure" });
    return [];
  }
}

export async function sitemapResponse(
  request: Request,
  env: Env,
  requestId: string | undefined,
  kitCatalog = false,
): Promise<Response> {
  const verdict = await checkPublicReadBudget(request, env);
  if (verdict.limited) {
    return publicRateLimitResponse(request, env.DISCORD_INVITE_URL, requestId, verdict.retryAfter);
  }
  // The published-only read degrades to static entries on database failure.
  const rows = await readSitemapEvents(env);
  const urls = buildSitemapUrls(env.APP_URL, crawlableEvents(rows));
  const compat = typeof __TWO_WEB_1033_COMPAT__ !== "undefined" && __TWO_WEB_1033_COMPAT__;
  if (kitCatalog && !compat) {
    if (env.DEALS_HUB_ENABLED === "true") {
      urls.push({
        loc: canonicalUrl(env.APP_URL, "/deals"),
        changefreq: "daily",
        priority: "0.7",
      });
    }
    if (env.IGDB_GAMES_ENABLED === "true") {
      for (const { slug } of await readSitemapGames(env)) {
        const path = `/games/${slug}`;
        if (gameSlugFromPath(path)) {
          urls.push({
            loc: canonicalUrl(env.APP_URL, path),
            changefreq: "weekly",
            priority: "0.6",
          });
        }
      }
    }
  }
  return new Response(renderSitemap(urls), {
    headers: { "content-type": "application/xml; charset=UTF-8", "cache-control": SEO_CACHE },
  });
}

export function robotsResponse(env: Env): Response {
  return new Response(buildRobots(env.APP_URL), {
    headers: { "content-type": "text/plain; charset=UTF-8", "cache-control": SEO_CACHE },
  });
}
