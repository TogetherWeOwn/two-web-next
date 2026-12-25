import type { Hono } from "hono";
import type { Env } from "./env";
import { cspReportsRoute } from "./csp-reports";
import { robotsResponse, sitemapResponse } from "./seo-responses";
import { staticMarkdown } from "./static-public";
export function registerSeoLeaves(app: Hono<{ Bindings: Env }>): void {
  app.get("/terms.md", async (c) => {
    const response = await staticMarkdown["/terms.md"](c.req.raw, c.env);
    return c.newResponse(response.body, response);
  });

  app.get("/sitemap.xml", (c) => c.redirect("/sitemap_index.xml", 301));
  app.get("/sitemap_index.xml", (c) => sitemapResponse(c.req.raw, c.env, c.get("requestId")));

  app.get("/robots.txt", (c) => robotsResponse(c.env));

  app.post("/csp-reports", cspReportsRoute);
}
