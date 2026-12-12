import type { Context, Hono } from "hono";
import { CROSSPLAY_PATH, crossplayCache, crossplayResults } from "./crossplay";
import type { Env } from "./env";
import { Layout, SiteFooter, SiteHeader } from "./page-shell";
import { About, Faq, Rules } from "./pages";
import { faqLastReviewed } from "./faq-last-reviewed";
import { rulesLastUpdated } from "./rules-last-updated";
import { CrossplayChecker } from "./screens/crossplay-checker";
import { PLANNER_CANONICAL, plannerJsonLd } from "./seo-json-ld";
import { vanityRedirects } from "./static-public";
import {
  PLANNER_DESCRIPTION,
  PLANNER_MARKDOWN,
  PLANNER_PATH,
  PLANNER_STYLES,
  PLANNER_TITLE,
  PLANNER_VARY,
  plannerBrowserCache,
  planSquad,
} from "./timezone-planner";
import { TimezonePlanner } from "./timezone-planner-view";

function legacyRedirect(path: keyof typeof vanityRedirects) {
  return (c: Context<{ Bindings: Env }>) => {
    const response = vanityRedirects[path](c.req.raw, c.env, c.get("requestId"));
    return c.newResponse(response.body, response);
  };
}

export function registerStaticLeaves(app: Hono<{ Bindings: Env }>): void {
  app.get("/discord", legacyRedirect("/discord"));
  app.get("/login", legacyRedirect("/login"));
  app.get("/community", legacyRedirect("/community"));
  app.get(CROSSPLAY_PATH, (c) => {
    const { searchParams } = new URL(c.req.url);
    c.header("cache-control", crossplayCache(searchParams));
    return c.html(<CrossplayChecker data={crossplayResults(searchParams)} />);
  });

  app.get(PLANNER_PATH, (c) => {
    const now = Date.now();
    const plan = planSquad(new URL(c.req.url).searchParams, now);
    c.header("cache-control", plannerBrowserCache(c.req.raw, plan, now));
    c.header("vary", PLANNER_VARY);
    return c.html(
      <Layout
        title={`${PLANNER_TITLE} — Together We Own`}
        shareDescription={PLANNER_DESCRIPTION}
        canonical={PLANNER_CANONICAL}
        markdownAlternate={PLANNER_MARKDOWN}
        head={<link rel="stylesheet" href={PLANNER_STYLES} />}
        theme="home"
      >
        <SiteHeader account={false} />
        <main id="main" tabindex={-1}>
          <TimezonePlanner plan={plan} />
          <script
            type="application/ld+json"
            dangerouslySetInnerHTML={{ __html: plannerJsonLd() }}
          />
        </main>
        <SiteFooter />
      </Layout>,
    );
  });

  app.get("/about", (c) => {
    c.header("cache-control", "public, max-age=3600");
    return c.html(<About appUrl={c.env.APP_URL} />);
  });

  app.get("/faq", (c) => {
    const stamp = faqLastReviewed(c.env.FAQ_LAST_REVIEWED);
    c.header("cache-control", "public, max-age=3600");
    return c.html(<Faq appUrl={c.env.APP_URL} lastReviewed={stamp} />);
  });

  app.get("/rules", (c) => {
    const stamp = rulesLastUpdated(c.env.RULES_LAST_UPDATED);
    c.header("cache-control", "public, max-age=3600");
    return c.html(<Rules appUrl={c.env.APP_URL} lastUpdated={stamp} />);
  });
}
