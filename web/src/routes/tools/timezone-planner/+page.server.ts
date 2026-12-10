import { PLANNER_VARY, plannerBrowserCache, planSquad } from "../../../../../src/timezone-planner";
import { TimezonePlanner } from "../../../../../src/timezone-planner-view";
import type { PageServerLoad } from "./$types";

// The same-origin island enhances the SSR form under script-src 'self'.
export const csr = false;

export const load: PageServerLoad = async ({ url, request, setHeaders }) => {
  const now = Date.now();
  const plan = planSquad(url.searchParams, now);
  setHeaders({ "cache-control": plannerBrowserCache(request, plan, now), vary: PLANNER_VARY });
  // The shared JSX view escapes all values before Kit embeds the markup.
  return { planner: await TimezonePlanner({ plan }).toString() };
};
