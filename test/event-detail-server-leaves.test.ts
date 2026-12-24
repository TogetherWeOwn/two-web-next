import { jsx } from "hono/jsx/jsx-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../src/db/index";
import type { Env } from "../src/env";
import { EventMetadata } from "../src/events/detail-leaves";
import { resolveKitEventDetail, type KitEventDetailStore } from "../src/events/kit-detail";
import { kitOpenSeat, kitSeatActionBar } from "../src/events/kit-seat-actions";
import { ATTENDEE_PAGE_SIZE, type PublicEvent } from "../src/events/reads";
import type { KitSession } from "../src/kit-session";
import { renderEventLeaves } from "./helpers/event-leaves";

const KEY = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const now = new Date("2030-01-10T20:00:00Z");
const member: KitSession = {
  userId: "100000000000000001",
  username: "Moderator",
  avatar: null,
  member: true,
  moderator: true,
};
const event: PublicEvent = {
  id: 7,
  icsSequence: 4n,
  eventKey: KEY,
  title: "Chess night",
  game: "Chess",
  description: "Bring a board.",
  startsAt: now,
  endsAt: new Date("2030-01-10T22:00:00Z"),
  timezone: "UTC",
  location: "Hall",
  capacity: 10,
  status: "published",
  rsvpOpen: true,
  goingCount: 0,
  goingOccupancy: 0,
  discordEventId: null,
  discordSyncFailedAt: null,
  discordSyncFailureCode: null,
  syncRevision: 1,
  syncedRevision: 0,
  agentGrantId: null,
  proofMarker: null,
  agentVersion: 1,
  createdBy: null,
  recurrenceFrequency: null,
  recurrenceCount: null,
  recurrenceEndsOn: null,
  parentEventId: null,
  recurrenceIndex: null,
  createdAt: now,
  updatedAt: now,
};

async function resolve(
  overrides: Partial<PublicEvent> = {},
  viewer: KitSession | null = member,
  search = "",
) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  const store: KitEventDetailStore = {
    dbForFn: async () => ({}) as Db,
    getEventFn: async () => ({ ...event, ...overrides }),
    neighborsFn: async () => ({ previous: null, next: null }),
    relatedFn: async () => [],
    seriesFn: async () => null,
    attendeesFn: vi.fn(async () =>
      Array.from({ length: ATTENDEE_PAGE_SIZE + 1 }, (_, n) => ({
        id: `owner-${n}`,
        name: `<img src=x>${n}`,
      })),
    ),
    viewerRsvpFn: vi.fn(async () => null),
    waitlistFn: async () => null,
    suggestionsFn: async () => [],
  };
  const outcome = await resolveKitEventDetail({
    key: KEY,
    path: `/e/${KEY}`,
    search,
    env: { APP_URL: "https://next.example.test" } as Env,
    session: viewer
      ? { status: "authenticated", session: viewer }
      : { status: "guest", session: null },
    joinResult: null,
    setHeaders: () => {},
    store,
  });
  if (outcome.kind !== "ok") throw new Error(`Expected detail, got ${outcome.kind}`);
  return { model: outcome.model, store };
}

afterEach(() => vi.useRealTimers());

describe("shared event detail server leaves", () => {
  it.each(["draft", "published", "past", "cancelled"])(
    "escapes the %s share block",
    async (status) => {
      const { model } = await resolve();
      const next = {
        ...model,
        status,
        title: '<img src=x onerror="bad">',
        canonical: 'https://next.example.test/e/key?x="<script>',
      };
      const html = renderEventLeaves(next).share;
      expect(html).not.toMatch(/<img|<script|onerror="bad"/);
      if (status === "draft") {
        expect(html).toContain('data-testid="event-share-draft-note"');
        expect(html).not.toMatch(/<a\b|<input\b|<button\b|data-copy-toast/);
      } else {
        expect(html).toContain("&quot;&lt;script>");
        expect(html).toContain('data-testid="event-manual-copy"');
        expect(html).toMatch(/data-testid="event-copy-link" hidden/);
        expect(html.includes("data-native-share-status")).toBe(status === "published");
      }
    },
  );

  it.each([null, { ...member, member: false }])(
    "keeps member rows out of guest/nonmember HTML",
    async (viewer) => {
      const { model, store } = await resolve({}, viewer);
      expect(store.attendeesFn).not.toHaveBeenCalled();
      expect(store.viewerRsvpFn).not.toHaveBeenCalled();
      expect(model.attendees).toEqual([]);
      expect(renderEventLeaves(model).roster).not.toContain("owner-");
      expect(renderEventLeaves(model).roster).toContain(
        viewer ? "event-roster-members-only" : "event-roster-guest-nudge",
      );
      if (viewer) expect(renderEventLeaves(model).roster).toContain("</a> to see who");
      expect(renderEventLeaves(model).rsvp).not.toContain("<form");
    },
  );

  it("escapes fields, slices lookahead and preserves paging/auth actions", async () => {
    const { model } = await resolve(
      { location: '<svg onload="bad">', organizer_name: "<script>host</script>" },
      member,
      "?attendees=2&bad=secret",
    );
    expect(renderEventLeaves(model).metadata).toContain("&lt;svg");
    const honoMetadata = jsx(EventMetadata, {
      model,
      showTimeFromNow: true,
      showSpotsLeft: true,
    }).toString();
    expect(honoMetadata).toContain("&lt;script&gt;host&lt;/script&gt;");
    expect(renderEventLeaves(model).roster).toContain("&lt;img src=x>0");
    expect(renderEventLeaves(model).roster).not.toMatch(/<(?:img|svg|script)\b/);
    expect(renderEventLeaves(model).roster).toContain(`owner-${ATTENDEE_PAGE_SIZE - 1}`);
    expect(renderEventLeaves(model).roster).not.toContain(`owner-${ATTENDEE_PAGE_SIZE}`);
    expect(renderEventLeaves(model).roster).toContain(`href="/e/${KEY}?attendees=3"`);
    expect(renderEventLeaves(model).roster).toContain("event-attendees-current-page");
    expect(renderEventLeaves(model).roster).not.toContain("Who's going (");
    expect(renderEventLeaves(model).rsvp).toContain(`action="/e/${KEY}/rsvp?attendees=2"`);
    expect(renderEventLeaves(model).rsvp).toContain('data-login-url="/auth/discord?next=%2Fe%2F');
    expect(renderEventLeaves(model).rsvp).not.toContain("secret");
    const fallback = await resolve({}, member, "?attendees=2junk");
    expect(renderEventLeaves(fallback.model).rsvp).toContain(`action="/e/${KEY}/rsvp"`);
  });

  it.each(["going", "waitlisted", "maybe", "not_going"])(
    "uses the shared focusable %s control after overrides",
    async (status) => {
      const { model } = await resolve();
      const html = renderEventLeaves({
        ...model,
        answer: { status, syncedToDiscordAt: null },
        waitlistPosition: 2,
      }).rsvp;
      expect(html).toContain('tabindex="-1"');
      expect(html).toContain('name="status" value="withdraw"');
      expect(html).toContain(
        status === "going"
          ? "rsvp-confirmed"
          : status === "waitlisted"
            ? "waitlist-position"
            : `rsvp-${status === "maybe" ? "maybe" : "not-going"}`,
      );
      expect(html).toContain('data-island="rsvp-button"');
    },
  );

  it("uses occupancy, paused and server-end verdicts without a viewer clock", async () => {
    const full = await resolve({ goingCount: 1, goingOccupancy: 10 });
    expect(renderEventLeaves(full.model).rsvp).toContain("waitlist-join");
    expect(renderEventLeaves(full.model).metadata).toContain("1 of 10 going");
    const paused = await resolve({ rsvpOpen: false });
    expect(renderEventLeaves(paused.model).rsvp).toContain("rsvp-paused");
    expect(renderEventLeaves(paused.model).rsvp).not.toContain('type="submit"');
    const ended = await resolve({ endsAt: now });
    expect(ended.model.rsvpClosed).toBe("past");
    expect(renderEventLeaves(ended.model).rsvp).toContain("rsvp-closed");
    expect(renderEventLeaves(ended.model).rsvp).not.toContain("<form");
    expect(renderEventLeaves(ended.model).metadata).not.toContain('data-testid="event-spots-left"');
    const open = await resolve();
    expect(open.model.rsvpClosed).toBeNull();
    expect(renderEventLeaves(open.model).rsvp).toContain("data-rsvp-form");
    expect(renderEventLeaves(open.model).rsvp).not.toContain("rsvp-closed");
    expect(renderEventLeaves(open.model).metadata).toContain('data-testid="event-spots-left"');

    vi.setSystemTime(new Date(0));
    expect(Date.now()).toBeLessThan(Date.parse(ended.model.endsAt));
    const endedAgain = renderEventLeaves(ended.model);
    expect(endedAgain).toEqual(renderEventLeaves(ended.model));
    expect(endedAgain.rsvp).toContain("rsvp-closed");
    expect(endedAgain.rsvp).not.toContain("<form");
    expect(endedAgain.metadata).not.toContain('data-testid="event-spots-left"');
    vi.setSystemTime(new Date("2099-01-01T00:00:00Z"));
    expect(Date.now()).toBeGreaterThan(Date.parse(open.model.endsAt));
    const openAgain = renderEventLeaves(open.model);
    expect(openAgain).toEqual(renderEventLeaves(open.model));
    expect(openAgain.rsvp).toContain("data-rsvp-form");
    expect(openAgain.rsvp).not.toContain("rsvp-closed");
    expect(openAgain.metadata).toContain('data-testid="event-spots-left"');

    const forcedClosed = renderEventLeaves({ ...open.model, rsvpClosed: "past" });
    expect(forcedClosed.rsvp).toContain("rsvp-closed");
    expect(forcedClosed.rsvp).not.toContain("<form");
    expect(forcedClosed.metadata).not.toContain('data-testid="event-spots-left"');
    vi.setSystemTime(new Date(0));
    const forcedOpen = {
      ...ended.model,
      rsvpClosed: null,
      isEnded: false,
      lifecycle: null,
    };
    expect(renderEventLeaves(forcedOpen).rsvp).toContain("data-rsvp-form");
    expect(renderEventLeaves(forcedOpen).rsvp).not.toContain("rsvp-closed");
    expect(renderEventLeaves(forcedOpen).metadata).toContain('data-seat-refresh="initial"');
    expect(renderEventLeaves(forcedOpen).metadata).toContain('data-testid="event-spots-left"');
    expect(kitOpenSeat(forcedOpen)).toBe("0 of 10 in");
  });

  it("projects open-seat copy and the native action from the same RSVP snapshot", async () => {
    const { model } = await resolve(
      {
        startsAt: new Date("2030-01-10T21:00:00Z"),
        goingCount: 1,
        goingOccupancy: 2,
      },
      member,
      "?attendees=2",
    );
    expect(kitSeatActionBar(model)).toEqual({
      state: "open",
      title: "2 of 10 in",
      detail: "Sign-ups open",
      action: `/e/${KEY}/rsvp?attendees=2`,
    });
    expect(renderEventLeaves(model).rsvp).toContain(`/e/${KEY}/rsvp?attendees=2`);
    expect(renderEventLeaves(model).metadata).toContain('data-seat-refresh="initial"');
    expect(renderEventLeaves(model).metadata).toContain("data-spots>8 of 10 spots left</span>");
    expect(kitOpenSeat(model)).toBe("2 of 10 in");
    expect(kitOpenSeat({ ...model, capacity: null })).toBe("1 going");
    expect(kitOpenSeat({ ...model, goingOccupancy: 10 })).toBeNull();
    expect(kitOpenSeat({ ...model, rsvpOpen: false })).toBeNull();
    expect(kitOpenSeat({ ...model, isOngoing: true })).toBeNull();
    expect(kitOpenSeat({ ...model, rsvpClosed: "past" })).toBeNull();
    expect(kitOpenSeat({ ...model, status: "cancelled" })).toBeNull();
    expect(kitOpenSeat({ ...model, viewerMember: false })).toBeNull();
    expect(
      kitOpenSeat({ ...model, answer: { status: "going", syncedToDiscordAt: null } }),
    ).toBeNull();
    expect(
      kitSeatActionBar({
        ...model,
        answer: { status: "going", syncedToDiscordAt: null },
      }),
    ).toEqual({ state: "saved", title: "You're in", detail: "Starts at 21:00" });
  });

  it("keeps review form-free and the cancelled hidden-row difference explicit", async () => {
    const { model } = await resolve({ status: "cancelled" }, member, "?review=1");
    expect(renderEventLeaves(model).rsvp).toContain("RSVP is disabled in preview.");
    expect(renderEventLeaves(model).rsvp).not.toContain("<form");
    expect(renderEventLeaves(model).rsvp).not.toContain("data-island");
    expect(renderEventLeaves(model).metadata).toContain("data-event-time-from-now");
    const hono = jsx(EventMetadata, {
      model,
      showTimeFromNow: false,
      showSpotsLeft: false,
    }).toString();
    expect(hono).not.toContain("data-event-time-from-now");
  });

  it("retains fallback times, wire-year text, timezone mounts and empty-roster copy", async () => {
    const { model } = await resolve({
      startsAt: new Date(NaN),
      endsAt: new Date(NaN),
      timezone: "Invalid/Zone",
    });
    const empty = { ...model, attendees: [] };
    expect(renderEventLeaves(empty).metadata).toContain("Time unavailable");
    expect(renderEventLeaves(empty).metadata).toContain("(UTC)");
    for (const mount of [
      "data-event-device-timezone",
      "data-event-chosen-timezone",
      "data-event-time-from-now",
    ]) {
      expect(renderEventLeaves(empty).metadata).toContain(mount);
    }
    expect(renderEventLeaves(empty).roster).toContain("No one is listed as going yet.");
    const wire = await resolve({
      startsAt: new Date("+010000-01-10T20:00:00Z"),
      endsAt: new Date("+010000-01-10T22:00:00Z"),
    });
    expect(wire.model.googleCalendarUrl).toBeNull();
    expect(renderEventLeaves(wire.model).metadata).toContain("+010000-01-10T20:00:00.000Z");
  });
});
