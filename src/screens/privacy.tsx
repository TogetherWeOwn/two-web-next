import type { FC } from "hono/jsx";
import { canonicalUrl, PAGE_DESCRIPTIONS } from "../seo";
import { JoinNotice } from "../join-notice-view";
import { JOIN_HREF, Leaf } from "../page-shell";
import { PREVIOUS_PUBLISHED_POLICIES } from "../privacy-history";

export const Privacy: FC<{ appUrl: string; version: number; html: string }> = ({
  appUrl,
  version,
  html,
}) => (
  <Leaf
    title="Privacy policy — Together We Own"
    canonical={canonicalUrl(appUrl, "/privacy")}
    description={PAGE_DESCRIPTIONS.privacy}
    headingId="privacy-heading"
    heading="Privacy policy"
  >
    <p class="strap" data-testid="privacy-version">
      Version {version}, current policy
    </p>
    <div data-testid="privacy-policy" dangerouslySetInnerHTML={{ __html: html }} />
    <h2>Previous published versions</h2>
    <p>
      Historical snapshots kept in the site&apos;s public history. These are not the current policy.
    </p>
    <ul>
      {PREVIOUS_PUBLISHED_POLICIES.map((entry) => (
        <li key={entry.id}>
          <a href={entry.href}>Version {entry.version} on GitHub (public repository)</a>
        </li>
      ))}
    </ul>
    <JoinNotice />
    <p>
      <a class="btn" href={JOIN_HREF} data-testid="privacy-join">
        Join with Discord
      </a>{" "}
      <a href="/">Back to the homepage</a>
    </p>
  </Leaf>
);
