import { PLANNER_CACHE, planSquad } from "../../../../../src/timezone-planner";
import { TimezonePlanner } from "../../../../../src/timezone-planner-view";
import type { PageServerLoad } from "./$types";

// The same-origin island enhances the SSR form under script-src 'self'.
export const csr = false;

export const load: PageServerLoad = async ({ url, setHeaders }) => {
  setHeaders({ "cache-control": PLANNER_CACHE });
  // The shared JSX view escapes all values before Kit embeds the markup.
  return { planner: await TimezonePlanner({ plan: planSquad(url.searchParams) }).toString() };
};
