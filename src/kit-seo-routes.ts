export const KIT_SEO_PATHS = { robots: "/robots.txt", sitemap: "/sitemap_index.xml" } as const;

export function catalogSitemapFromPath(path: string): "index" | number | undefined {
  if (path === "/sitemap-games.xml") return "index";
  const page = /^\/sitemap-games-([1-9][0-9]{0,4})\.xml$/.exec(path)?.[1];
  if (page && Number(page) <= 50_000) return Number(page);
}

const paths = [...Object.values(KIT_SEO_PATHS), "/games"];
export const KIT_SEO_ROUTES = [
  ...paths.map((path) => ({ method: "GET", path, enabled: true, reads: "public" }) as const),
  {
    method: "GET",
    path: "/sitemap-[catalogSitemap].xml",
    enabled: true,
    reads: "public",
    dynamic: {
      id: "/sitemap-[catalogSitemap].xml",
      matches: (raw: string, decoded: string) => raw === decoded && !!catalogSitemapFromPath(raw),
    },
  },
] as const;
