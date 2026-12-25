import { describe, expect, it } from "vitest";
import { savedEventReview } from "../src/admin/event-saved-review";
import { renderEventReview } from "./helpers/event-leaves";

describe("saved-event review server-only presentation", () => {
  it("escapes saved text in every review part", () => {
    const review = savedEventReview(
      {
        eventKey: 'key"><script>',
        status: "draft",
        location: "Hall",
        startsAt: new Date("2030-01-10T23:00:00Z"),
        endsAt: new Date("2030-01-11T00:00:00Z"),
      },
      new Date("2030-01-10T00:00:00Z"),
    );
    const html = renderEventReview(
      {
        ...review,
        guidance: '<img src=x onerror="alert(1)">',
        corrections: [
          {
            href: "#f-location",
            label: "<svg onload=alert(1)>",
            message: "<script>alert(1)</script>",
          },
        ],
      },
      "banner",
    );
    expect(renderEventReview(review, "actions")).toContain(
      'href="/admin/events/key%22%3E%3Cscript%3E"',
    );
    const rsvp = renderEventReview(review, "rsvp");
    expect(rsvp).toMatch(/disabled(?:="")? aria-describedby="preview-rsvp-hint"/);
    expect(rsvp).toContain('id="preview-rsvp-hint">RSVP is disabled in preview.');
    expect(rsvp).not.toContain("<form");
    expect(html).toContain("&lt;img");
    expect(html).toContain("&lt;svg");
    expect(html).toContain("&lt;script>alert(1)&lt;/script>");
    expect(html).not.toMatch(/<(?:script|svg|img)\b/);
  });
});
