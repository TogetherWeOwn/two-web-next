import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import app from "./helpers/site-app";
import { events, memberDataAccessLogs, rsvps } from "../src/db/admin-schema";
import { users } from "../src/db/schema";
import { getPublicEvent, listGoingAttendees, listJson } from "../src/events/reads";
import { createMemorySessionStore } from "../src/sessions";
import { cookieFor, env, EVENT_KEY, MEMBER, MODERATOR, seed, SUBJECT } from "./helpers/member-data";
import { createMemberDataFixture, type MemberDataFixture } from "./helpers/member-data-db";

const NAMELESS_EMPTY_ID = "100000000000000105";
const NAMELESS_MISSING_ID = "100000000000000106";

describe.skipIf(!process.env.DATABASE_URL)(
  "going-count badge agrees with the roster (isolated agent-testdb schema)",
  () => {
    let fixture: MemberDataFixture;
    let sessions = createMemorySessionStore();
    const request = (init: RequestInit = {}) =>
      app.request(`/e/${EVENT_KEY}`, init, {
        ...env,
        ADMIN_DB: fixture.db,
        SESSION_STORE: sessions,
      });
    const memberPage = async () => {
      const res = await request({ headers: { cookie: await cookieFor(sessions, MEMBER) } });
      expect(res.status).toBe(200);
      return res.text();
    };
    const logs = () => fixture.db.select().from(memberDataAccessLogs);
    const eventRow = async () => (await fixture.db.select().from(events))[0]!;

    beforeAll(async () => {
      fixture = await createMemberDataFixture(process.env.DATABASE_URL!);
    });
    beforeEach(async () => {
      await fixture.reset();
      await seed(fixture.db);
      await fixture.db.update(events).set({ capacity: 2 });
      sessions = createMemorySessionStore();
    });
    afterEach(async () => {
      await fixture?.reset();
    });
    afterAll(() => fixture?.dispose());

    it.each([
      ["empty stored name", NAMELESS_EMPTY_ID, true],
      ["missing user row", NAMELESS_MISSING_ID, false],
    ])(
      "one nameless (%s) + one named going row: badge is attributable, seats are occupancy",
      async (_shape, namelessId, insertUser) => {
        const db = fixture.db;
        const event = await eventRow();
        if (insertUser) await db.insert(users).values({ id: namelessId, username: "" });
        await db.insert(rsvps).values({ eventId: event.id, userId: namelessId, status: "going" });

        const roster = await listGoingAttendees(db, event.id);
        expect(roster).toEqual([{ id: SUBJECT.userId, name: SUBJECT.username }]);

        const single = await getPublicEvent(db, EVENT_KEY);
        expect(single?.goingCount).toBe(roster.length);
        expect(single?.goingOccupancy).toBe(2);
        const listed = (await listJson(db, { limit: 10, offset: 0 })).rows.find(
          (row) => row.eventKey === EVENT_KEY,
        );
        expect(listed?.goingCount).toBe(roster.length);
        expect(listed?.goingOccupancy).toBe(2);

        const html = await memberPage();
        expect(html).toContain("<span data-count>1 of 2 going</span>");
        expect(html).toContain(">Full</span>");
        expect(html).toContain("full. Cap is 2.");
        expect(html).toContain('data-testid="waitlist-join"');
        expect(html).toContain('data-full="true"');
        expect(html).not.toContain('data-testid="rsvp-going"');
        expect(html).toContain(`<a href="/members/${SUBJECT.userId}">${SUBJECT.username}</a>`);
        expect(html).not.toContain(namelessId);
        expect(await logs()).toMatchObject([
          { subjectUserIds: [SUBJECT.userId], subjectCount: 1, route: "events.page" },
        ]);

        const put = await app.request(
          `/events/${EVENT_KEY}/rsvp`,
          {
            method: "PUT",
            headers: {
              cookie: await cookieFor(sessions, MEMBER),
              "content-type": "application/json",
              origin: "https://next.example.test",
            },
            body: JSON.stringify({ status: "going" }),
          },
          { ...env, ADMIN_DB: fixture.db, SESSION_STORE: sessions },
        );
        expect(put.status).toBe(201);
        expect(((await put.json()) as { data: { status: string } }).data.status).toBe("waitlisted");
      },
    );

    it("nameless-only going rows count as nobody going, with an empty roster", async () => {
      const db = fixture.db;
      const event = await eventRow();
      await db.delete(rsvps);
      await db.insert(users).values({ id: NAMELESS_EMPTY_ID, username: "" });
      await db
        .insert(rsvps)
        .values({ eventId: event.id, userId: NAMELESS_EMPTY_ID, status: "going" });

      expect(await listGoingAttendees(db, event.id)).toEqual([]);
      const single = await getPublicEvent(db, EVENT_KEY);
      expect(single?.goingCount).toBe(0);
      expect(single?.goingOccupancy).toBe(1);

      const html = await memberPage();
      expect(html).toContain("<span data-count>0 of 2 going</span>");
      expect(html).toContain(">1 of 2 spots left</span>");
      expect(html).toContain('data-testid="rsvp-going"');
      expect(html).not.toContain('data-testid="event-attendees"');
      expect(html).not.toContain(NAMELESS_EMPTY_ID);
      expect(await logs()).toHaveLength(0);
    });

    it("positive control: all-named at capacity is full and the roster lists both", async () => {
      const db = fixture.db;
      const event = await eventRow();
      await db
        .insert(rsvps)
        .values({ eventId: event.id, userId: MODERATOR.userId, status: "going" });

      const roster = await listGoingAttendees(db, event.id);
      expect(roster).toEqual([
        { id: SUBJECT.userId, name: SUBJECT.username },
        { id: MODERATOR.userId, name: MODERATOR.username },
      ]);
      expect((await getPublicEvent(db, EVENT_KEY))?.goingCount).toBe(roster.length);

      const html = await memberPage();
      expect(html).toContain("<span data-count>2 of 2 going</span>");
      expect(html).toContain(">Full</span>");
      expect(html).toContain("This one's full. Cap is 2.");
      expect(html).toContain('data-testid="waitlist-join"');
      expect(html).not.toContain('data-testid="rsvp-going"');
    });

    it("positive control: all-named below capacity agrees and is not full", async () => {
      const db = fixture.db;
      const event = await eventRow();

      const roster = await listGoingAttendees(db, event.id);
      expect(roster).toEqual([{ id: SUBJECT.userId, name: SUBJECT.username }]);
      expect((await getPublicEvent(db, EVENT_KEY))?.goingCount).toBe(roster.length);

      const html = await memberPage();
      expect(html).toContain("<span data-count>1 of 2 going</span>");
      expect(html).toContain(">1 of 2 spots left</span>");
      expect(html).toContain('data-testid="rsvp-going"');
      expect(html).not.toContain("full. Cap is");
    });

    it("positive control: empty event counts zero with no roster", async () => {
      const db = fixture.db;
      const event = await eventRow();
      await db.delete(rsvps);

      expect(await listGoingAttendees(db, event.id)).toEqual([]);
      expect((await getPublicEvent(db, EVENT_KEY))?.goingCount).toBe(0);

      const html = await memberPage();
      expect(html).toContain("<span data-count>0 of 2 going</span>");
      expect(html).toContain(">2 of 2 spots left</span>");
      expect(html).not.toContain('data-testid="event-attendees"');
      expect(html).toContain('data-testid="rsvp-going"');
      expect(await logs()).toHaveLength(0);
    });
  },
);
