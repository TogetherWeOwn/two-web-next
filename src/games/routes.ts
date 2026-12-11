import type { Env } from "../env";

declare const __TWO_WEB_1033_COMPAT__: boolean;

export const DEALS_MARKDOWN_PATH = "/deals.md";

// The 1033 compat packet forces the catalog off regardless of the flags.
export function catalogBuildEnabled(): boolean {
  return !(typeof __TWO_WEB_1033_COMPAT__ !== "undefined" && __TWO_WEB_1033_COMPAT__);
}

// Site chrome links the deals hub only when /deals itself would render.
export function dealsHubLinked(flag: string | undefined): boolean {
  return catalogBuildEnabled() && flag === "true";
}

export function gamesIndexLinked(games: string | undefined, index: string | undefined): boolean {
  return catalogBuildEnabled() && games === "true" && index === "true";
}

export function gamesBrowseHref(
  env: Pick<Env, "IGDB_GAMES_ENABLED" | "GAMES_INDEX_ENABLED" | "DEALS_HUB_ENABLED">,
): "/games" | "/deals?view=games" | null {
  if (!catalogBuildEnabled() || env.IGDB_GAMES_ENABLED !== "true") return null;
  if (env.GAMES_INDEX_ENABLED === "true") return "/games";
  return env.DEALS_HUB_ENABLED === "true" ? "/deals?view=games" : null;
}

const catalogPrefix = /^\/(?:deals|games(?:[./]|$))/;
export function catalogNamespace(path: string): boolean {
  if (catalogPrefix.test(path)) return true;
  if (!path.includes("%")) return false;
  // Encoded aliases are rejected too. Canonical matches always use the literal path.
  try {
    return catalogPrefix.test(decodeURIComponent(path));
  } catch {
    return false;
  }
}

export function gameSlugFromPath(path: string): string | undefined {
  if (!path.startsWith("/games/")) return;
  const slug = path.slice("/games/".length);
  if (slug.length <= 55 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) return slug;
}

export const GAME_SHARE_IMAGE_SUFFIX = "/share.png";

export function gameShareSlugFromPath(path: string): string | undefined {
  if (path.endsWith(GAME_SHARE_IMAGE_SUFFIX))
    return gameSlugFromPath(path.slice(0, -GAME_SHARE_IMAGE_SUFFIX.length));
}

export function gameDetailOrShareSlugFromPath(path: string): string | undefined {
  return gameSlugFromPath(path) ?? gameShareSlugFromPath(path);
}

export function gameMarkdownSlugFromPath(path: string): string | undefined {
  if (path.endsWith(".md")) return gameSlugFromPath(path.slice(0, -".md".length));
}

export function catalogNotFound(request: Request): Response {
  return new Response(request.method === "HEAD" ? null : "Not found", {
    status: 404,
    headers: { "X-Robots-Tag": "noindex, nofollow", "Cache-Control": "no-store" },
  });
}
