// Board caption copy: the single source for the scope + window line both
// twins render. Pure (no store, no db): the Kit twin imports this module
// directly, so the Hono and Kit captions stay byte-identical and the window
// math lives in exactly one place.
import type { MemberScope } from "./members";

export const RELATIVE_NEIGHBORS = 5;
export const OVERALL_CAP = 100;
export const SPARKS_BOARD_PATH = "/leaderboards/members?board=sparks";
export const SPARKS_FILTER_ERROR = "Rooms Sparked shows only all-time, overall rankings";

export type BoardCaptionQuery = {
  season: string;
  scope: MemberScope;
  activity: string | null;
};

export function boardCaption({ season, scope, activity }: BoardCaptionQuery): string {
  const label = activity === null ? "every game" : activity;
  const base = `Going counts, season ${season}, ${label}`;
  return scope === "overall"
    ? `Overall (ranks 1–${OVERALL_CAP}): ${base}`
    : `Around you (${RELATIVE_NEIGHBORS} above and below): ${base}`;
}
