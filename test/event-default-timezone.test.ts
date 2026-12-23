import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventFormPage } from "../src/admin/pages";
import { occurrences, parseRecurrenceForm } from "../src/admin/recurrence";
import { adminApp } from "../src/admin/routes";
import { mergePatchInput } from "../src/admin/store-event-writes";
import { parseEventForm, parseHumanEventForm, utcToWall } from "../src/admin/validation";
import { events } from "../src/db/admin-schema";
import type { Env } from "../src/env";
import { createMemorySessionStore } from "../src/sessions";
import { cookieFor, env, MODERATOR } from "./helpers/member-data";
import { createMemberDataFixture, type MemberDataFixture } from "./helpers/member-data-db";

vi.mock("../src/admin/writeback", () => ({ dispatchWriteBack: vi.fn() }));

// Written out here on purpose. Importing the shared constant would let a wrong default pass.
const CHICAGO = "America/Chicago";
const FORM = {
  title: "Friday squad night",
  starts_at: "2027-01-15 20:00",
  ends_at: "2027-01-15 22:00",
};
const BLANKS = [
  ["omitted", {}],
  ["null", { timezone: null }],
  ["empty", { timezone: "" }],
  ["whitespace", { timezone: "   " }],
] as const;

describe("a new event without a time zone uses Chicago", () => {
  it.each(BLANKS)("%s in the API and the staff form", (_label, timezone) => {
    for (const parse of [parseEventForm, parseHumanEventForm]) {
      const parsed = parse({ ...FORM, ...timezone });
      expect(parsed.timezone).toBe(CHICAGO);
      expect(parsed.startsAtUtc.toISOString()).toBe("2027-01-16T02:00:00.000Z");
    }
  });

  it("offers Chicago in the empty form and keeps a submitted zone", async () => {
    const zoneInput = async (values: Record<string, unknown>) =>
      String(await EventFormPage({ mode: "new", values, errors: {} })).match(
        /<input[^>]*name="timezone"[^>]*>/,
      )?.[0];
    expect(await zoneInput({})).toContain(`value="${CHICAGO}"`);
    expect(await zoneInput({ timezone: "Europe/London" })).toContain('value="Europe/London"');
  });

  it("reads local times on both sides of each clock change", () => {
    const start = (starts_at: string, ends_at: string) =>
      parseEventForm({ ...FORM, starts_at, ends_at }).startsAtUtc.toISOString();
    expect(start("2027-03-13 20:00", "2027-03-13 22:00")).toBe("2027-03-14T02:00:00.000Z");
    expect(start("2027-03-14 20:00", "2027-03-14 22:00")).toBe("2027-03-15T01:00:00.000Z");
    expect(start("2027-11-06 20:00", "2027-11-06 22:00")).toBe("2027-11-07T01:00:00.000Z");
    expect(start("2027-11-07 20:00", "2027-11-07 22:00")).toBe("2027-11-08T02:00:00.000Z");
  });

  it("refuses a Chicago time that the spring clock change skips", () => {
    expect(() =>
      parseEventForm({ ...FORM, starts_at: "2027-03-14 02:30", ends_at: "2027-03-14 04:00" }),
    ).toThrow(
      expect.objectContaining({
        fields: { starts_at: expect.stringContaining(`never occurred in ${CHICAGO}`) },
      }),
    );
  });

  it.each([
    ["spring", "2027-03-07", ["2027-03-08T02:00:00.000Z", "2027-03-15T01:00:00.000Z"]],
    ["autumn", "2027-10-31", ["2027-11-01T01:00:00.000Z", "2027-11-08T02:00:00.000Z"]],
  ])("keeps a weekly event at 20:00 across the %s change", (_label, day, instants) => {
    const form = {
      ...FORM,
      starts_at: `${day} 20:00`,
      ends_at: `${day} 22:00`,
      recurrence_frequency: "weekly",
      recurrence_count: "2",
    };
    const { startsAtUtc, endsAtUtc, timezone } = parseEventForm(form);
    const rule = parseRecurrenceForm(form)!;
    const starts = [
      ...occurrences(startsAtUtc, endsAtUtc, timezone, rule.frequency, rule.count).values(),
    ].map(({ startsAt }) => startsAt);
    expect(starts.map((at) => at.toISOString())).toEqual(instants);
    expect(starts.map((at) => utcToWall(at, CHICAGO).slice(11))).toEqual(["20:00", "20:00"]);
  });

  it("still checks the repeat-until date when the time zone is blank", () => {
    expect(() =>
      parseRecurrenceForm({
        ...FORM,
        timezone: "",
        recurrence_frequency: "weekly",
        recurrence_ends_on: "2027-01-14",
      }),
    ).toThrow(
      expect.objectContaining({
        fields: { recurrence_ends_on: "The repeat-until date is before the first meeting." },
      }),
    );
  });
});

describe("a stored or chosen time zone stays", () => {
  it.each(["Europe/London", "Europe/Berlin", "Asia/Tokyo"])("accepts %s", (timezone) => {
    expect(parseEventForm({ ...FORM, timezone }).timezone).toBe(timezone);
  });

  it("keeps the zone and instant when an edit leaves the time zone out", () => {
    const base = {
      title: "London league",
      game: null,
      description: null,
      accessibilityNotes: null,
      timezone: "Europe/London",
      location: null,
      organizer_name: null,
      join_url: null,
      join_instructions: null,
      capacity: null,
      startsAt: new Date("2027-07-15T19:00:00.000Z"),
      endsAt: new Date("2027-07-15T21:00:00.000Z"),
    };
    expect(mergePatchInput(base, { title: "Renamed" })).toMatchObject({
      title: "Renamed",
      timezone: "Europe/London",
      startsAtUtc: base.startsAt,
      endsAtUtc: base.endsAt,
    });
  });
});

describe.skipIf(!process.env.DATABASE_URL)("staff form to database", () => {
  let fixture: MemberDataFixture;
  let post: (values: Record<string, string>) => Promise<Response>;

  beforeAll(async () => {
    fixture = await createMemberDataFixture(process.env.DATABASE_URL!);
    const store = createMemorySessionStore();
    const cookie = await cookieFor(store, MODERATOR);
    const app = adminApp({ sessionStore: store, db: fixture.db });
    post = async (values) =>
      app.request(
        "/events",
        {
          method: "POST",
          headers: { cookie, origin: env.APP_URL },
          body: new URLSearchParams(values),
        },
        { ...env, ADMIN_DB: fixture.db } as Env,
      );
  });
  beforeEach(() => fixture.reset());
  afterAll(() => fixture?.dispose());

  it.each([
    ["no time zone", {}, CHICAGO, "2027-01-16T02:00:00.000Z"],
    ["a blank time zone", { timezone: "" }, CHICAGO, "2027-01-16T02:00:00.000Z"],
    ["London", { timezone: "Europe/London" }, "Europe/London", "2027-01-15T20:00:00.000Z"],
  ])("saves an event sent with %s", async (_label, timezone, zone, startsAt) => {
    const response = await post({ ...FORM, ...timezone });
    expect(response.status).toBe(303);
    const [saved] = await fixture.db.select().from(events).where(eq(events.title, FORM.title));
    expect(saved!.timezone).toBe(zone);
    expect(saved!.startsAt.toISOString()).toBe(startsAt);
  });
});
