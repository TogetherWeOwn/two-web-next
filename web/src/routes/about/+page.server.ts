import { env } from "cloudflare:workers";
import type { PageServerLoad } from "./$types";
import { aboutPageData } from "../../../../src/about-content";
import {
  ABOUT_EDGE_DOCUMENT,
  ABOUT_EDGE_FILL,
  isAboutEdgeRequest,
} from "../../../../src/about-edge-policy";
import { LEAF_CRITICAL_CSS } from "../../../../src/leaf-critical-css";

// Server-rendered only: the strap, lead and fact cards are in the raw fetch
// body, so the no-JS contract holds and there is no inline bootstrap script
// for the CSP (script-src 'self') to block. No island on this page.
export const csr = false;

// Same reads and cache policy as the Hono handler (src/static-leaves.tsx):
// APP_URL only. No session, no cookie, no database — the page stays 200
// during an app-DB outage, exactly like the Hono leaf.
export const load: PageServerLoad = async ({ request, isDataRequest, locals, setHeaders }) => {
  setHeaders({ "cache-control": "public, max-age=3600" });
  if (
    !isDataRequest &&
    !locals.restoredWrite &&
    request.headers.get(ABOUT_EDGE_FILL) === "1" &&
    isAboutEdgeRequest(request, env.APP_URL)
  ) {
    setHeaders({ [ABOUT_EDGE_DOCUMENT]: "1" });
  }
  return { ...aboutPageData(env.APP_URL), leafCss: LEAF_CRITICAL_CSS };
};
