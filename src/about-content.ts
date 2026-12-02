// About-leaf content source, shared by the Hono leaf (src/screens/about.tsx)
// and the Kit page (web/src/routes/about/). Pure data: no session, no
// cookie, no database — importing this module must never connect to
// anything. Kit and its Markdown alternate use the current copy, while
// the Hono screen retains its original copy until retirement.

export const ABOUT_STRAP = "Est. 1998";
const KIT_ABOUT_STRAP = "18+ · Mostly evenings";

export const ABOUT_LEAD =
  "An adult gaming community that spent most of its life private. Now the doors are open: turn up, say hello, come back.";

const SHARED_FACTS: Array<[string, string]> = [
  [
    "Voice-first",
    "The community lives in voice. Turn up, say hello, and come back — that is the whole membership path.",
  ],
  [
    "No application, no interview",
    "You start as a Prospect. Show up a few times, play, become a Member. The ladder records trust and time, not grind.",
  ],
];

const HISTORY_HEADING = "From forum threads to voice rooms";
const HISTORY = "Forum years, then voice years — duos, trios, quads, squads. Today: doors open.";

export const ABOUT_FACTS: Array<[string, string]> = [
  ...SHARED_FACTS,
  [HISTORY_HEADING, `Founded in 1998. ${HISTORY}`],
];

const KIT_ABOUT_FACTS: typeof ABOUT_FACTS = [...SHARED_FACTS, [HISTORY_HEADING, HISTORY]];

export type AboutPageData = {
  appUrl: string;
  strap: typeof KIT_ABOUT_STRAP;
  lead: typeof ABOUT_LEAD;
  facts: typeof KIT_ABOUT_FACTS;
};

// The Kit load function only reorders the same reads as the Hono handler
// (src/static-leaves.tsx): APP_URL alone. Kept here (not in the Kit route)
// so the root suite can pin it without importing SvelteKit or worker code.
export function aboutPageData(appUrl: string): AboutPageData {
  return { appUrl, strap: KIT_ABOUT_STRAP, lead: ABOUT_LEAD, facts: KIT_ABOUT_FACTS };
}
