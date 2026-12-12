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

describe("RSVP waitlist admission (TOG-20410 R3)", () => {
  it("a new going answer is written to the waitlist line first", async () => {
    const handle = fakeRsvpDb({
      event: EVENT,
      existing: null,
      throttleCount: { n: 0, wait: 1 },
      finalRow: () => ({
        status: handle.inserted[0]?.status ?? "MISSING",
        syncedToDiscordAt: null,
      }),
    });

    const r = await writeRsvp(handle.db, "some-key", "member-1", "going");

    expect(r.ok).toBe(true);
    expect(handle.inserted).toHaveLength(1);
    expect(handle.inserted[0]?.status).toBe("waitlisted");
    if (r.ok) {
      expect(r.answer.status).toBe("waitlisted");
    }
  });
});
