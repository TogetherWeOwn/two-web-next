import { serializeSigned } from "./helpers/signed-cookie.mjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "./helpers/site-app";
import {
  getEventNeighbors,
  getPublicEventRow,
  listGoingAttendees,
  listRelatedEvents,
  type PublicEvent,
} from "../src/events/reads";
import { env, EVENT_KEY, SUBJECT } from "./helpers/member-data";

const { connect, ddl, query, throttleStore } = vi.hoisted(() => ({
  connect: vi.fn(),
  ddl: vi.fn(),
  query: vi.fn(),
  throttleStore: vi.fn(async () => null),
}));
vi.mock("postgres", () => ({ default: connect }));
vi.mock("../src/events/reads", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/events/reads")>()),
  getPublicEventRow: vi.fn(),
  withGoingCount: vi.fn(async (_db: unknown, row: PublicEvent) => row),
  getEventNeighbors: vi.fn(),
  listRelatedEvents: vi.fn(),
  listGoingAttendees: vi.fn(),
}));

const event: PublicEvent = {
  id: 1,
  icsSequence: 1n,
  eventKey: EVENT_KEY,
  title: "Friday night games",
  description: null,
  game: null,
  startsAt: new Date("2099-11-04T20:00:00Z"),
  endsAt: new Date("2099-11-04T22:00:00Z"),
  timezone: "UTC",
  location: null,
  capacity: null,
  status: "published",
  discordEventId: null,
  discordSyncFailedAt: null,
  discordSyncFailureCode: null,
  syncRevision: 1,
  syncedRevision: 0,
  agentGrantId: null,
  proofMarker: null,
  agentVersion: 1,
  createdBy: null,
  rsvpOpen: true,
  recurrenceFrequency: null,
  recurrenceCount: null,
  recurrenceEndsOn: null,
  parentEventId: null,
  recurrenceIndex: null,
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01"),
  goingCount: 1,
  goingOccupancy: 1,
};
const signedCookie = async (token: string) =>
  (
    await serializeSigned("__Host-two_session", token, env.SESSION_SECRET, {
      path: "/",
      secure: true,
    })
  ).split(";")[0]!;
const request = (cookie?: string) =>
  app.request(
    `/e/${EVENT_KEY}`,
    {
      headers: cookie ? { cookie } : {},
    },
    {
      ...env,
      ADMIN_DB: {},
      DB: { connectionString: "postgres://unused.invalid/session-fixture" },
      THROTTLE_STORE: throttleStore,
    },
  );

beforeEach(() => {
  vi.clearAllMocks();
  ddl.mockRejectedValue(new Error("session DDL unavailable"));
  query.mockRejectedValue(new Error("session storage unavailable"));
  connect.mockReturnValue(Object.assign(query, { unsafe: ddl }));
  vi.mocked(getPublicEventRow).mockResolvedValue(event);
  vi.mocked(getEventNeighbors).mockResolvedValue({ previous: null, next: null });
  vi.mocked(listRelatedEvents).mockResolvedValue([]);
  vi.mocked(listGoingAttendees).mockResolvedValue([{ id: SUBJECT.userId, name: SUBJECT.username }]);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("guest event pages with unavailable session storage", () => {
  it.each(["absent", "invalid signature", "wrong token prefix"])(
    "%s cookie preserves aggregate-only published 200 and draft denial",
    async (kind) => {
      const cookie =
        kind === "absent"
          ? undefined
          : kind === "invalid signature"
            ? "__Host-two_session=two_forged.invalid"
            : await signedCookie("not-a-session-token");
      const res = await request(cookie);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("Friday night games");
      expect(html).toContain("1 going");
      for (const value of [SUBJECT.username, SUBJECT.userId, "event-attendees", "Who's going ("])
        expect(html).not.toContain(value);
      expect(html).toContain('data-testid="event-join-pitch"');
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(res.headers.get("vary")).toBe("Cookie");
      expect(res.headers.get("set-cookie")).toBeNull();

      vi.mocked(getPublicEventRow).mockResolvedValue({ ...event, status: "draft" });
      const draft = await request(cookie);
      expect(draft.status).toBe(403);
      const draftBody = await draft.text();
      expect(draftBody).toContain("You do not have access to this");
      expect(draftBody).toContain('data-testid="error-home"');
      expect(listGoingAttendees).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
      expect(ddl).not.toHaveBeenCalled();
      expect(throttleStore).toHaveBeenCalledTimes(2);
    },
  );

  it("a usable signed token still resolves storage and fails closed on session storage failure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await request(await signedCookie(`two_${"A".repeat(43)}`));
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain(SUBJECT.username);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalled();
    expect(ddl).not.toHaveBeenCalled();
    expect(throttleStore).toHaveBeenCalledTimes(1);
    expect(listGoingAttendees).not.toHaveBeenCalled();
  });
});
