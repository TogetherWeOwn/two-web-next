import type { Hono } from "hono";
import type { Env } from "./env";
import { cspReportsRoute } from "./csp-reports";
import { Leaf } from "./page-shell";
import { Privacy } from "./pages";
import { POLICY_VERSION, renderPolicyMarkdown } from "./privacy";
import { POLICY_MARKDOWN } from "./privacy-content";
import { canonicalUrl } from "./seo";
import { robotsResponse, sitemapResponse } from "./seo-responses";
import { staticMarkdown } from "./static-public";
import { TERMS_DESCRIPTION, TERMS_HTML, TERMS_TITLE, TERMS_VERSION } from "./ai-friendly/terms";

const PRIVACY_HTML = renderPolicyMarkdown(POLICY_MARKDOWN);

export function registerSeoLeaves(app: Hono<{ Bindings: Env }>): void {
  app.get("/privacy", (c) => {
    c.header("cache-control", "public, max-age=3600");
    return c.html(<Privacy appUrl={c.env.APP_URL} version={POLICY_VERSION} html={PRIVACY_HTML} />);
  });

  app.get("/terms", (c) => {
    c.header("cache-control", "public, max-age=3600");
    return c.html(
      <Leaf
        title={`${TERMS_TITLE} — Together We Own`}
        canonical={canonicalUrl(c.env.APP_URL, "/terms")}
        description={TERMS_DESCRIPTION}
        headingId="terms-heading"
        heading={TERMS_TITLE}
        inlineCriticalCss={false}
        head={<meta name="two-terms-version" content={TERMS_VERSION} />}
      >
        <div data-testid="terms-of-use" dangerouslySetInnerHTML={{ __html: TERMS_HTML }} />
      </Leaf>,
    );
  });
  app.get("/terms.md", async (c) => {
    const response = await staticMarkdown["/terms.md"](c.req.raw, c.env);
    return c.newResponse(response.body, response);
  });

  app.get("/sitemap.xml", (c) => c.redirect("/sitemap_index.xml", 301));
  app.get("/sitemap_index.xml", (c) => sitemapResponse(c.req.raw, c.env, c.get("requestId")));

  app.get("/robots.txt", (c) => robotsResponse(c.env));

  app.post("/csp-reports", cspReportsRoute);
}
