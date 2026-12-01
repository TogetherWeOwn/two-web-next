import { renderPolicyMarkdown } from "./privacy";
import { TERMS_SOURCE } from "./terms-content";

export const TERMS_TITLE = "Together We Own Terms of Use";
export const TERMS_DESCRIPTION = "Terms for using Together We Own, operated by TWO Gaming LLC.";

// Set to the UTC date of the first production release before promoting it.
export const TERMS_EFFECTIVE_DATE_UTC = "2026-12-02";

export const TERMS_MARKDOWN = TERMS_SOURCE.replace(
  "{date the page goes live}",
  TERMS_EFFECTIVE_DATE_UTC,
);

// The page shell supplies the title. Promote its sections to h2 and render
// the single approved relative link without enabling links in the policy parser.
const sections = TERMS_SOURCE.slice(TERMS_SOURCE.indexOf("\n\n") + 2);
export const TERMS_HTML = renderPolicyMarkdown(sections.replace(/^### /gm, "## ")).replace(
  "[Privacy Policy](/privacy)",
  '<a href="/privacy">Privacy Policy</a>',
);
