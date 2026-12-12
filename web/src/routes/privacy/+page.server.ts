import { env } from "cloudflare:workers";
import type { PageServerLoad } from "./$types";
import { POLICY_VERSION, renderPolicyMarkdown } from "../../../../src/privacy";
import { POLICY_MARKDOWN } from "../../../../src/privacy-content";
import { LEAF_CRITICAL_CSS } from "../../../../src/leaf-critical-css";

const PRIVACY_HTML = renderPolicyMarkdown(POLICY_MARKDOWN);

export const csr = false;

export const load: PageServerLoad = async ({ setHeaders }) => {
  setHeaders({ "cache-control": "public, max-age=3600" });
  return {
    html: PRIVACY_HTML,
    version: POLICY_VERSION,
    appUrl: env.APP_URL,
    leafCss: LEAF_CRITICAL_CSS,
  };
};
