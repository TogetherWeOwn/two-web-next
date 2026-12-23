import type { FC } from "hono/jsx";
import { canonicalUrl, PAGE_DESCRIPTIONS } from "../seo";
import { JoinNotice } from "../join-notice-view";
import { JOIN_HREF, Leaf } from "../page-shell";
import { FAQS } from "../faq-content";

export { FAQS };

export const Faq: FC<{ appUrl: string; lastReviewed: { iso: string; label: string } | null }> = ({
  appUrl,
  lastReviewed,
}) => (
  <Leaf
    title="FAQ — Together We Own"
    canonical={canonicalUrl(appUrl, "/faq")}
    description={PAGE_DESCRIPTIONS.faq}
    headingId="faq-heading"
    heading="Frequently asked questions"
  >
    <p class="strap">New here? Start here</p>
    <p class="lead">
      Short answers to what newcomers actually ask. If yours isn't here, ask in general or DM a
      moderator.
    </p>
    {lastReviewed ? (
      <p data-testid="faq-last-reviewed" class="strap">
        Last reviewed <time datetime={lastReviewed.iso}>{lastReviewed.label}</time>
      </p>
    ) : null}
    <div data-testid="faq-list">
      {FAQS.map((group) => (
        <section aria-labelledby={group.sectionId} key={group.sectionId}>
          <h2 id={group.sectionId}>{group.section}</h2>
          <div>
            {group.items.map(([q, a, link]) => (
              <div class="card" key={q}>
                <h3>{q}</h3>
                {link?.href === JOIN_HREF ? <JoinNotice /> : null}
                <p>
                  {a}
                  {link ? (
                    <>
                      {" "}
                      <a href={link.href}>{link.label}</a>
                    </>
                  ) : null}
                </p>
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
    <JoinNotice />
    <p>
      <a class="btn" href={JOIN_HREF} data-testid="faq-join">
        Join with Discord
      </a>{" "}
      <a href="/">Back to the homepage</a>
    </p>
  </Leaf>
);
