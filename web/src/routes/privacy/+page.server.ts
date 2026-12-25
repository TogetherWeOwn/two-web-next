import { env } from "cloudflare:workers";
import type { PageServerLoad } from "./$types";
import { POLICY_VERSION, renderPolicyPage } from "../../../../src/privacy";
import { POLICY_MARKDOWN } from "../../../../src/privacy-content";

const PRIVACY_HTML = renderPolicyPage(POLICY_MARKDOWN, "privacy-heading");

export const csr = false;

export const load: PageServerLoad = async ({ setHeaders }) => {
  setHeaders({ "cache-control": "public, max-age=3600" });
  return { html: PRIVACY_HTML, version: POLICY_VERSION, appUrl: env.APP_URL };
};
