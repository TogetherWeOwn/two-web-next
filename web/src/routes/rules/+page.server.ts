import { env } from "cloudflare:workers";
import type { PageServerLoad } from "./$types";
import { rulesPageData } from "../../../../src/rules-content";
import { LEAF_CRITICAL_CSS } from "../../../../src/leaf-critical-css";

export const csr = false;

export const load: PageServerLoad = async ({ setHeaders }) => {
  setHeaders({ "cache-control": "public, max-age=3600" });
  return { ...rulesPageData(env.APP_URL, env.RULES_LAST_UPDATED), leafCss: LEAF_CRITICAL_CSS };
};
