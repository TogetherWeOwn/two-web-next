// SEO parity slice (W4): sitemap + per-env robots + crawl-set contract.
//
// Ports two-web routes/web.php's sitemap/robots closures. The crawl set rule
// (TOG-7072): published events only — drafts 403 for guests, cancelled answers
// 410 Gone (TOG-6781), and the past archive is never indexed. Route-level
// 403/410 for /e/{key} land with the events slice (W8); this module pins the
// sitemap side: only published keys are ever emitted, and /events/past is
// never a sitemap entry.

import { PRODUCTION_APEX } from "./http/robots";
import { PUBLIC_ROUTE_SLOTS } from "./seo-slots";

export type SitemapUrl = {
  loc: string;
  lastmod?: string;
  changefreq: string;
  priority: string;
};

// The event fields the sitemap needs. W8 fills these from the published-events
// query (same scope as the legacy sitemap: status = published, ordered by
// starts_at); the status filter below is the contract, not the query. The
// union mirrors every events.status value so an archived "past" row is
// rejected here too, not only by the query.
export type SitemapEventCandidate = {
  key: string;
  status: "published" | "draft" | "cancelled" | "past";
  updatedAt: string | null;
};

export type SitemapEvent = {
  key: string;
  updatedAt: string | null;
};

// Only published events are crawlable. Drafts (403 for guests), cancelled
// (410 Gone) and archived past-status events must never appear in the index.
export function crawlableEvents(candidates: SitemapEventCandidate[]): SitemapEvent[] {
  return candidates
    .filter((e) => e.status === "published")
    .map((e) => ({ key: e.key, updatedAt: e.updatedAt }));
}

export const stripTrailingSlash = (url: string) => url.replace(/\/+$/, "");

// Canonical builder for the funnel + profile page components (home, join,
// member profile): APP_URL is an unconstrained string binding, so a trailing
// slash must never leak a double-slash canonical (TOG-10118 review: such
// canonicals 404). Events shells build their own canonicals in W8.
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

// Brand share image (rich unfurls): one approved static asset reused as the
// og:image on every canonical page — no new artwork, no per-event covers.
// PNG, not the SVG logo: Discord and X crawlers unfurl PNG reliably while
// SVG support is spotty. The 1200x630 card carries the Logo/Icon 1 lockup.
// Shared by the Hono Layout (page-shell.tsx) and the
// Kit heads (SiteMetadata.svelte, ProfileView.svelte) so both renderers emit
// identical share image tags.
export const SHARE_IMAGE_PATH = "/og-1200x630.png";

// Absolute share-image URL from the page canonical's origin (og:image must be
// absolute; deriving from the canonical keeps every environment self-
// describing). A relative canonical cannot happen (canonicalUrl always
// prefixes APP_URL); the fallback keeps the tag well-formed anyway.
export function shareImageUrl(canonical: string): string {
  try {
    return new URL(SHARE_IMAGE_PATH, canonical).href;
  } catch {
    return SHARE_IMAGE_PATH;
  }
}

// Static entries come from the public route slots (seo-slots.ts); published
// /e/{key} rows follow at 0.6. A sitemap must never list a URL that 404s, and
// /events/past stays out.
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

// robots.txt is dynamic, never a static file in public/ (TOG-7071: a hardcoded
// public/robots.txt once shadowed the route on staging because the CDN serves
// static files before the Worker runs). The Sitemap line names this
// environment's APP_URL host so each environment advertises itself.
export function buildRobots(appUrl: string): string {
  return `User-agent: *\nDisallow:\nSitemap: ${stripTrailingSlash(appUrl)}/sitemap_index.xml\n`;
}
