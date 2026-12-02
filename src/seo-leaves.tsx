// Policy/SEO leaves: `/privacy`, `/sitemap.xml`, `/sitemap_index.xml`, `/robots.txt`,
// `POST /csp-reports`.
//
// Disjoint from the OAuth/login extraction: no session reads here —
// `/privacy` and `/robots.txt` are fully static, `/sitemap_index.xml`
// degrades to the static entries when the database is down, and the CSP
// sink answers 204 when everything behind it is down. One register function
// behind the same barrel pattern as the event routes and the static leaves;
// `src/index.tsx` only calls it. Registered pre-session so the CSP sink
// keeps its funnel posture (same placement as the Worker entry had it:
// before the session-touching join/auth handlers).
import type { Hono } from "hono";
import { STATIC_MD_CACHE } from "./ai-friendly/md";
import { markdownOk } from "./ai-friendly/response";
import type { Env } from "./env";
import { cspReportsRoute } from "./csp-reports";
import { Leaf } from "./page-shell";
import { Privacy } from "./pages";
import { POLICY_VERSION, renderPolicyMarkdown } from "./privacy";
import { POLICY_MARKDOWN } from "./privacy-content";
import { canonicalUrl } from "./seo";
import { robotsResponse, sitemapResponse } from "./seo-responses";
import {
  mdTerms,
  TERMS_DESCRIPTION,
  TERMS_EFFECTIVE_DATE_UTC,
  TERMS_HTML,
  TERMS_TITLE,
} from "./ai-friendly/terms";

// Pre-rendered once at module load, so the request path performs zero reads
// of any kind (see the `/privacy` comment below).
const PRIVACY_HTML = renderPolicyMarkdown(POLICY_MARKDOWN);

export function registerSeoLeaves(app: Hono<{ Bindings: Env }>): void {
  // Versioned privacy policy (N1: TOG-9893 — ports two-web routes/funnel.php's
  // `/privacy` + PrivacyController). Funnel-style: no session, no cookie, no
  // cache, no database — stays 200 during an app-DB outage. The markdown is
  // bundled at build (src/privacy-content.ts, generated from
  // content/privacy-policy-vN.md) and pre-rendered once at module load, so the
  // request path performs zero reads of any kind. CSP comes from the global
  // secureHeaders middleware in the Worker entry.
  app.get("/privacy", (c) => {
    c.header("cache-control", "public, max-age=3600");
    return c.html(<Privacy appUrl={c.env.APP_URL} version={POLICY_VERSION} html={PRIVACY_HTML} />);
  });

  app.get("/terms", (c) => {
    c.header("cache-control", "public, max-age=3600");
    return c.html(
      <Leaf
        title={TERMS_TITLE}
        canonical={canonicalUrl(c.env.APP_URL, "/terms")}
        description={TERMS_DESCRIPTION}
        headingId="terms-heading"
        heading={TERMS_TITLE}
        inlineCriticalCss={false}
      >
        <p class="strap">
          — Effective <time datetime={TERMS_EFFECTIVE_DATE_UTC}>{TERMS_EFFECTIVE_DATE_UTC}</time>
        </p>
        <div data-testid="terms-of-use" dangerouslySetInnerHTML={{ __html: TERMS_HTML }} />
      </Leaf>,
    );
  });
  app.get("/terms.md", async (c) => {
    const appUrl = c.env.APP_URL;
    const response = await markdownOk(c.req.raw, appUrl, mdTerms(appUrl), STATIC_MD_CACHE);
    return c.newResponse(response.body, response);
  });

  // Sitemap: published /e/{key} rows plus the static entries.
  // Drafts (403) and cancelled events (410) stay out of the index.
  // W6 adds /join (changefreq monthly, priority 0.9 — same as legacy).
  app.get("/sitemap.xml", (c) => c.redirect("/sitemap_index.xml", 301));
  app.get("/sitemap_index.xml", (c) => sitemapResponse(c.req.raw, c.env, c.get("requestId")));

  // robots.txt is dynamic, not a static file in public/ (TOG-7071): the Sitemap line names this
  // environment's APP_URL host, so each environment advertises itself.
  app.get("/robots.txt", (c) => robotsResponse(c.env));

  // CSP violation sink (TOG-10107 — ports two-web routes/funnel.php's
  // `POST /csp-reports`). Funnel posture by placement: registered before any
  // session-touching handler and the handler itself reads no session, no
  // cookie, no cache, no database — it answers 204 during an app-DB outage.
  // Deliberately no throttle: throttle reads the database-backed store, like
  // `/discord`. Flood control lives in the handler instead.
  app.post("/csp-reports", cspReportsRoute);
}
