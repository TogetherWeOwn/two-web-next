const catalogPrefix = /^\/(?:deals|games[./])/;
export function catalogNamespace(path: string): boolean {
  if (catalogPrefix.test(path)) return true;
  if (!path.includes("%")) return false;
  // Encoded aliases are rejected too. Canonical matches always use the literal path.
  try {
    const decoded = decodeURIComponent(path);
    return decoded === "/games" || catalogPrefix.test(decoded);
  } catch {
    return false;
  }
}

export function gameSlugFromPath(path: string): string | undefined {
  if (!path.startsWith("/games/")) return;
  const slug = path.slice("/games/".length);
  if (slug.length <= 55 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) return slug;
}

export function catalogPageNumber(value: string): number | undefined {
  if (!/^[1-9][0-9]{0,7}$/.test(value)) return;
  return Number(value);
}

export function catalogSitemapFromPath(path: string): "index" | number | undefined {
  if (path === "/sitemap-games.xml") return "index";
  const page = /^\/sitemap-games-([1-9][0-9]{0,4})\.xml$/.exec(path)?.[1];
  if (page && Number(page) <= 50_000) return Number(page);
}

export function catalogNotFound(request: Request): Response {
  return new Response(request.method === "HEAD" ? null : "Not found", {
    status: 404,
    headers: { "X-Robots-Tag": "noindex, nofollow", "Cache-Control": "no-store" },
  });
}
