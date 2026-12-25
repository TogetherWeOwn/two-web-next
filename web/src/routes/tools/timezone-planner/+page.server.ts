import { PLANNER_VARY, plannerBrowserCache, planSquad } from "../../../../../src/timezone-planner";
import type { PageServerLoad } from "./$types";

export const csr = false;

export const load: PageServerLoad = ({ url, request, setHeaders }) => {
  const now = Date.now();
  const plan = planSquad(url.searchParams, now);
  setHeaders({ "cache-control": plannerBrowserCache(request, plan, now), vary: PLANNER_VARY });
  return { plan };
};
