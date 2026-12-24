import type { FC } from "hono/jsx";
import { canonicalUrl, PAGE_DESCRIPTIONS } from "../seo";
import { Leaf } from "../page-shell";

export const Privacy: FC<{ appUrl: string; version: number; html: string }> = ({
  appUrl,
  version,
  html,
}) => (
  <Leaf
    title="Privacy Policy — Together We Own"
    canonical={canonicalUrl(appUrl, "/privacy")}
    description={PAGE_DESCRIPTIONS.privacy}
    headingId="privacy-heading"
    heading="Privacy Policy"
    head={<meta name="two-policy-version" content={String(version)} />}
  >
    <div data-testid="privacy-policy" dangerouslySetInnerHTML={{ __html: html }} />
    <p>
      <a href="/">Back to the homepage</a>
    </p>
  </Leaf>
);
