import type { FC } from "hono/jsx";
import { Leaf } from "../page-shell";
import { canonicalUrl } from "../seo";
import { TERMS_DESCRIPTION, TERMS_EFFECTIVE_DATE_UTC, TERMS_HTML, TERMS_TITLE } from "../terms";

export const Terms: FC<{ appUrl: string }> = ({ appUrl }) => (
  <Leaf
    title={TERMS_TITLE}
    canonical={canonicalUrl(appUrl, "/terms")}
    description={TERMS_DESCRIPTION}
    headingId="terms-heading"
    heading={TERMS_TITLE}
  >
    <p class="strap">
      — Effective <time datetime={TERMS_EFFECTIVE_DATE_UTC}>{TERMS_EFFECTIVE_DATE_UTC}</time>
    </p>
    <div data-testid="terms-of-use" dangerouslySetInnerHTML={{ __html: TERMS_HTML }} />
  </Leaf>
);
