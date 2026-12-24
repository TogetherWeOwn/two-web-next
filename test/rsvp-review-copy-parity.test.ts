import { readFileSync } from "node:fs";
import { jsx } from "hono/jsx/jsx-runtime";
import { expect, it } from "vitest";
import { RsvpAction } from "../src/admin/pages/shell";
import { rsvpPauseReviewCopy } from "../src/admin/rsvp-review";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";
import { eventRow } from "./helpers/admin-validation-correction";
import { stripTags } from "./helpers/refused-edit-roster";

const TITLE = 'Night <b>"one"</b> & two';

it("states the same pause review in the Svelte and Hono pages", async () => {
  const { renderPage, cleanup } = await createKitSsrRenderer(
    "web/src/lib/AdminRsvpPauseReview.svelte",
  );
  try {
    const kit = renderPage({}, { title: TITLE, eventKey: eventRow.eventKey, titleSuffix: " (x)" });
    const hono = String(
      jsx(RsvpAction, {
        row: {
          ...eventRow,
          title: TITLE,
          status: "published",
          endsAt: new Date("2099-01-01T00:00:00Z"),
        },
      }),
    );
    const body = kit.slice(kit.indexOf("<body>"));
    for (const copy of Object.values(rsvpPauseReviewCopy)) expect(stripTags(body)).toContain(copy);
    expect(stripTags(body)).toBe(stripTags(hono));
    expect(body).not.toContain("<b>");
    expect(body).toContain(
      'aria-label="Pause RSVPs for Night &lt;b>&quot;one&quot;&lt;/b> &amp; two (x)"',
    );
    expect(body).toContain(`action="/admin/events/${eventRow.eventKey}/rsvp-pause"`);
  } finally {
    cleanup();
  }
});

it("keeps the review copy in one place", () => {
  for (const page of [
    "web/src/routes/admin/events/+page.svelte",
    "web/src/lib/AdminEventStatus.svelte",
  ]) {
    const source = readFileSync(page, "utf8");
    for (const copy of Object.values(rsvpPauseReviewCopy)) {
      expect(source, `${page} must not inline: ${copy}`).not.toContain(copy);
    }
  }
});
