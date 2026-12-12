import { env } from "cloudflare:workers";
import type { PageServerLoad } from "./$types";
import { faqPageData } from "../../../../src/faq-content";
import { LEAF_CRITICAL_CSS } from "../../../../src/leaf-critical-css";

export const csr = false;

export const load: PageServerLoad = async ({ setHeaders }) => {
  setHeaders({ "cache-control": "public, max-age=3600" });
  return { ...faqPageData(env.APP_URL, env.FAQ_LAST_REVIEWED), leafCss: LEAF_CRITICAL_CSS };
};
