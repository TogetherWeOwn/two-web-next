// Register the legacy machine routes, keeping the event suffix ahead of /e/:key.
import type { Hono } from "hono";
import { CROSSPLAY_MARKDOWN } from "../crossplay";
import type { Env } from "../env";
import { mdOk, staticMarkdown } from "../static-public";
import { PLANNER_MARKDOWN } from "../timezone-planner";
import { readEventMarkdown } from "./event-markdown";
import { EVENT_MARKDOWN_PATH, EVENTS_MARKDOWN_PATH } from "./kit-event-markdown-routes";
import { mdCrossplay, mdTerms, mdTimezonePlanner, STATIC_MD_CACHE } from "./md";

type App = Hono<{ Bindings: Env }>;

export function registerAiFriendlyRoutes(app: App): void {
  app.get("/llms.txt", staticMarkdown["/llms.txt"]);
  app.get("/about.md", staticMarkdown["/about.md"]);
  app.get("/faq.md", staticMarkdown["/faq.md"]);
  app.get("/rules.md", staticMarkdown["/rules.md"]);
  app.get("/privacy.md", staticMarkdown["/privacy.md"]);
  app.get("/terms.md", (c) => mdOk(c, mdTerms(c.env.APP_URL), STATIC_MD_CACHE));
  app.get("/join.md", staticMarkdown["/join.md"]);
  app.get(CROSSPLAY_MARKDOWN, (c) => mdOk(c, mdCrossplay(), STATIC_MD_CACHE));
  app.get(PLANNER_MARKDOWN, (c) => mdOk(c, mdTimezonePlanner(c.env.APP_URL), STATIC_MD_CACHE));

  app.get(EVENTS_MARKDOWN_PATH, async (c) => {
    const response = await readEventMarkdown(c.req.raw, c.env, c.get("requestId"));
    return c.newResponse(response.body, response);
  });

  // Keep the suffix handler ahead of the generic /e/:key document.
  app.get(EVENT_MARKDOWN_PATH, async (c) => {
    const response = await readEventMarkdown(c.req.raw, c.env, c.get("requestId"), () =>
      c.req.param("file").slice(0, -3),
    );
    return c.newResponse(response.body, response);
  });
}
