import { env } from "cloudflare:workers";
import { TERMS_HTML, TERMS_VERSION } from "../../../../src/ai-friendly/terms";
import type { PageServerLoad } from "./$types";

export const csr = false;

export const load: PageServerLoad = ({ setHeaders }) => {
  setHeaders({ "cache-control": "public, max-age=3600" });
  return { html: TERMS_HTML, version: TERMS_VERSION, appUrl: env.APP_URL };
};
