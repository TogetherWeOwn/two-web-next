import type { Hono } from "hono";
import type { Env } from "./env";
import { cspReportsRoute } from "./csp-reports";
import { dealsHubLinked } from "./games/routes";
import { PolicyPage } from "./policy-shell";
import { POLICY_VERSION, renderPolicyPage } from "./privacy";
import { POLICY_MARKDOWN } from "./privacy-content";
import { PAGE_DESCRIPTIONS } from "./seo";
import { robotsResponse, sitemapResponse } from "./seo-responses";
import { staticMarkdown } from "./static-public";
import { TERMS_DESCRIPTION, TERMS_HTML, TERMS_TITLE, TERMS_VERSION } from "./ai-friendly/terms";

const PRIVACY_HTML = renderPolicyPage(POLICY_MARKDOWN, "privacy-heading");

export function registerSeoLeaves(app: Hono<{ Bindings: Env }>): void {
  app.get("/privacy", (c) => {
    c.header("cache-control", "public, max-age=3600");
    return c.html(
      <PolicyPage
        appUrl={c.env.APP_URL}
        path="/privacy"
        title="Privacy Policy"
        description={PAGE_DESCRIPTIONS.privacy}
        version={{ name: "two-policy-version", number: String(POLICY_VERSION) }}
        headingId="privacy-heading"
        testId="privacy-policy"
        html={PRIVACY_HTML}
        dealsLinked={dealsHubLinked(c.env.DEALS_HUB_ENABLED)}
      />,
    );
  });

  app.get("/terms", (c) => {
    c.header("cache-control", "public, max-age=3600");
    return c.html(
      <PolicyPage
        appUrl={c.env.APP_URL}
        path="/terms"
        title={TERMS_TITLE}
        description={TERMS_DESCRIPTION}
        version={{ name: "two-terms-version", number: TERMS_VERSION }}
        headingId="terms-heading"
        testId="terms-of-use"
        html={TERMS_HTML}
        dealsLinked={dealsHubLinked(c.env.DEALS_HUB_ENABLED)}
      />,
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
