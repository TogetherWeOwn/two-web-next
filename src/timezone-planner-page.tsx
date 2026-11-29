import { Layout, SiteFooter, SiteHeader } from "./page-shell";
import { plannerJsonLd } from "./seo-json-ld";
import { PAGE_DESCRIPTIONS, PLANNER_CANONICAL } from "./seo";
import {
  PLANNER_MARKDOWN,
  PLANNER_STYLES,
  PLANNER_TITLE,
  type SquadPlan,
} from "./timezone-planner";
import { TimezonePlanner } from "./timezone-planner-view";

export function TimezonePlannerPage({ plan }: { plan: SquadPlan }) {
  return (
    <Layout
      title={`${PLANNER_TITLE} — Together We Own`}
      shareDescription={PAGE_DESCRIPTIONS.timezonePlanner}
      canonical={PLANNER_CANONICAL}
      markdownAlternate={PLANNER_MARKDOWN}
      head={<link rel="stylesheet" href={PLANNER_STYLES} />}
      theme="home"
    >
      <SiteHeader account={false} />
      <main id="main" tabindex={-1}>
        <TimezonePlanner plan={plan} />
        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: plannerJsonLd() }} />
      </main>
      <SiteFooter />
    </Layout>
  );
}
