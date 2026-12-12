// route-inventory: PUT /events/:key/rsvp

import { describe, expect, it } from "vitest";
import { writeRsvp } from "../src/events/rsvp";
import { fakeRsvpDb } from "./helpers/fake-rsvp-db";

const EVENT = {
  id: 7,
  eventKey: "some-key",
  status: "published",
  rsvpOpen: true,
  endsAt: new Date(Date.now() + 3_600_000),
  capacity: null,
};

describe("RSVP throttle budget (TOG-20410 R2)", () => {
  it("a member at the 12/min budget is refused with limited", async () => {
    const { db, inserted } = fakeRsvpDb({
      event: EVENT,
      existing: null,
      throttleCount: { n: 12, wait: 30 },
      finalRow: () => ({}),
    });

    const r = await writeRsvp(db, "some-key", "member-1", "going");

    expect(r.ok).toBe(false);
    if (!r.ok && r.reason === "limited") {
      expect(r.retryAfter).toBeGreaterThan(0);
    } else {
      throw new Error(`expected a limited refusal, got ${JSON.stringify(r)}`);
    }
    expect(inserted).toHaveLength(0);
  });
});
