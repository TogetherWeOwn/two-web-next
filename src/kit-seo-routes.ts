import { catalogSitemapFromPath } from "./games/routes.ts";

export const KIT_SEO_PATHS = { robots: "/robots.txt", sitemap: "/sitemap_index.xml" } as const;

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
