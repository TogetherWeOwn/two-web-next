// Database-free static leaves: `/discord`, `/login`, `/community`, `/about`,
// `/faq`, `/rules`.
//
// Disjoint from the OAuth/login extraction: no session, no cookie, no cache,
// no database — these handlers stay 200→302 when everything behind them is
// down. One register function behind the same barrel pattern as the event
// routes; `src/index.tsx` only calls it.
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
  PLANNER_CACHE,
  PLANNER_DESCRIPTION,
  PLANNER_MARKDOWN,
  PLANNER_PATH,
  PLANNER_STYLES,
  PLANNER_TITLE,
  planSquad,
} from "./timezone-planner";
import { plannerEdgeCache, renderPlannerWithEdgeCache } from "./timezone-planner-edge";
import { TimezonePlanner } from "./timezone-planner-view";

function legacyRedirect(path: keyof typeof vanityRedirects) {
  return (c: Context<{ Bindings: Env }>) => {
    const response = vanityRedirects[path](c.req.raw, c.env, c.get("requestId"));
    return c.newResponse(response.body, response);
  };
}

export function registerStaticLeaves(app: Hono<{ Bindings: Env }>): void {
  // The web-standards link checker reads literal route registrations.
  app.get("/discord", legacyRedirect("/discord"));
  app.get("/login", legacyRedirect("/login"));
  app.get("/community", legacyRedirect("/community"));
  app.get(CROSSPLAY_PATH, (c) => {
    const { searchParams } = new URL(c.req.url);
    c.header("cache-control", crossplayCache(searchParams));
    return c.html(<CrossplayChecker data={crossplayResults(searchParams)} />);
  });

  app.get(PLANNER_PATH, (c) => {
    c.header("cache-control", PLANNER_CACHE);
    return renderPlannerWithEdgeCache(
      {
        request: c.req.raw,
        appUrl: c.env.APP_URL,
        metadata: c.env.CF_VERSION_METADATA,
        renderer: "hono",
        edge: plannerEdgeCache(c.req.raw, (work) => c.executionCtx.waitUntil(work)),
      },
      async () => {
        const plan = planSquad(new URL(c.req.url).searchParams);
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
      },
    );
  });

  // Static funnel leaf (ports two-web routes/funnel.php's `/about`): dependency-free,
  // no controller, no session, no database — it stays 200 during an app-DB outage. No cookies are
  // read or set here on purpose, for the same reason.
  app.get("/about", (c) => {
    c.header("cache-control", "public, max-age=3600");
    return c.html(<About appUrl={c.env.APP_URL} />);
  });

  // Static FAQ (ports two-web routes/funnel.php's `/faq`): dependency-free like
  // `/about`, plus the config-driven "Last reviewed" stamp. An empty or
  // unparseable value hides the stamp instead of 500ing, mirroring /rules.
  app.get("/faq", (c) => {
    const stamp = faqLastReviewed(c.env.FAQ_LAST_REVIEWED);
    c.header("cache-control", "public, max-age=3600");
    return c.html(<Faq appUrl={c.env.APP_URL} lastReviewed={stamp} />);
  });

  // Static house rules (ports two-web `Route::view('/rules')`, TOG-5147): no database — renders
  // even when the bot's database is down. The last-updated stamp comes from config, and an empty
  // or unparseable value hides the stamp instead of 500ing (TOG-7323).
  app.get("/rules", (c) => {
    const stamp = rulesLastUpdated(c.env.RULES_LAST_UPDATED);
    c.header("cache-control", "public, max-age=3600");
    return c.html(<Rules appUrl={c.env.APP_URL} lastUpdated={stamp} />);
  });
}
