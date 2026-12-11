import { PRODUCTION_APEX } from "./http/robots";
import { PUBLIC_ROUTE_SLOTS } from "./seo-slots";

export type SitemapUrl = {
  loc: string;
  lastmod?: string;
  changefreq: string;
  priority: string;
};

export type SitemapEventCandidate = {
  key: string;
  status: "published" | "draft" | "cancelled" | "past";
  updatedAt: string | null;
};

export type SitemapEvent = {
  key: string;
  updatedAt: string | null;
};

export function crawlableEvents(candidates: SitemapEventCandidate[]): SitemapEvent[] {
  return candidates
    .filter((e) => e.status === "published")
    .map((e) => ({ key: e.key, updatedAt: e.updatedAt }));
}

export const stripTrailingSlash = (url: string) => url.replace(/\/+$/, "");

export const canonicalUrl = (appUrl: string, path: string): string =>
  `${stripTrailingSlash(appUrl)}${path}`;

export const SITE_DESCRIPTION = "Together We Own: a close-knit adult gaming community.";

export const CROSSPLAY_ORIGIN = `https://${PRODUCTION_APEX}`;

export const PAGE_DESCRIPTIONS = {
  about:
    "Together We Own is an 18+ voice-first adult gaming community. No application or interview — turn up in voice and play.",
  faq: "Answers to what newcomers ask about Together We Own: Discord joining, first-week voice nights, trust ranks, events, and profile privacy.",
  rules:
    "Five house rules for Together We Own (18+): adults only, respect the room, voice-first, play fair, and moderators have the last word.",
  privacy: `Plain-English privacy policy for ${PRODUCTION_APEX}: Discord sign-in only, no ads or ad trackers, cookieless speed metrics, and how deletion works.`,
  crossplay:
    "Check which games let PS5, Xbox Series X|S and PC players squad up. Search by game, platform pair, squad size and co-op mode before your next session.",
} as const;

// Default share image for canonical pages, including event pages.
// PNG, not the SVG logo: Discord and X crawlers unfurl PNG reliably while
// SVG support is spotty. The 1200x630 card carries the Logo/Icon 1 lockup.
// Shared by the Hono Layout (page-shell.tsx) and the
// Kit heads (SiteMetadata.svelte, ProfileView.svelte).
export const SHARE_IMAGE_PATH = "/og-1200x630.png";

export function shareImageUrl(canonical: string): string {
  try {
    return new URL(SHARE_IMAGE_PATH, canonical).href;
  } catch {
    return SHARE_IMAGE_PATH;
  }
}

export function buildSitemapUrls(appUrl: string, events: SitemapEvent[]): SitemapUrl[] {
  const base = stripTrailingSlash(appUrl);
  const urls: SitemapUrl[] = Object.entries(PUBLIC_ROUTE_SLOTS).map(([path, slot]) => ({
    loc: `${base}${path}`,
    changefreq: slot.changefreq,
    priority: slot.priority,
  }));
  for (const e of events) {
    urls.push({
      loc: `${base}/e/${e.key}`,
      ...(e.updatedAt ? { lastmod: e.updatedAt } : {}),
      changefreq: "weekly",
      priority: "0.6",
    });
  }
  return urls;
}

const escapeXml = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

export function renderSitemap(urls: SitemapUrl[]): string {
  const items = urls
    .map((u) =>
      [
        "    <url>",
        `        <loc>${escapeXml(u.loc)}</loc>`,
        ...(u.lastmod ? [`        <lastmod>${escapeXml(u.lastmod)}</lastmod>`] : []),
        `        <changefreq>${u.changefreq}</changefreq>`,
        `        <priority>${u.priority}</priority>`,
        "    </url>",
      ].join("\n"),
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${items}\n</urlset>\n`;
}

export function renderSitemapIndex(locations: string[]): string {
  const entries = locations.map((loc) => `  <sitemap><loc>${escapeXml(loc)}</loc></sitemap>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries.join("\n")}\n</sitemapindex>\n`;
}

export function buildRobots(appUrl: string): string {
  return `User-agent: *\nDisallow:\nSitemap: ${stripTrailingSlash(appUrl)}/sitemap_index.xml\n`;
}
