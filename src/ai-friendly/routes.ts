// Register the legacy machine routes, keeping the event suffix ahead of /e/:key.
import type { Context, Hono } from "hono";
import { CROSSPLAY_MARKDOWN } from "../crossplay";
import type { Env } from "../env";
import { staticMarkdown } from "../static-public";
import { PLANNER_MARKDOWN } from "../timezone-planner";
import { readEventMarkdown } from "./event-markdown";
import { EVENT_MARKDOWN_PATH, EVENTS_MARKDOWN_PATH } from "./kit-event-markdown-routes";
import { mdCrossplay, mdTimezonePlanner, STATIC_MD_CACHE } from "./md";
import { markdownOk } from "./response";

type App = Hono<{ Bindings: Env }>;

async function mdOk(c: Context<{ Bindings: Env }>, body: string): Promise<Response> {
  const response = await markdownOk(c.req.raw, c.env.APP_URL, body, STATIC_MD_CACHE);
  return c.newResponse(response.body, response);
}

function legacyStaticMarkdown(path: keyof typeof staticMarkdown) {
  return async (c: Context<{ Bindings: Env }>) => {
    const response = await staticMarkdown[path](c.req.raw, c.env);
    return c.newResponse(response.body, response);
  };
}

export function registerAiFriendlyRoutes(app: App): void {
  // The web-standards link checker reads literal route registrations.
  app.get("/llms.txt", legacyStaticMarkdown("/llms.txt"));
  app.get("/about.md", legacyStaticMarkdown("/about.md"));
  app.get("/faq.md", legacyStaticMarkdown("/faq.md"));
  app.get("/rules.md", legacyStaticMarkdown("/rules.md"));
  app.get("/privacy.md", legacyStaticMarkdown("/privacy.md"));
  app.get("/join.md", legacyStaticMarkdown("/join.md"));
  app.get(CROSSPLAY_MARKDOWN, (c) => mdOk(c, mdCrossplay()));
  app.get(PLANNER_MARKDOWN, (c) => mdOk(c, mdTimezonePlanner(c.env.APP_URL)));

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
