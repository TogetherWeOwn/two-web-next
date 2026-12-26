import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eventSaveBaseline, featuredSaveBaseline } from "../src/admin/save-baseline";
import { getEvent, getFeatured } from "../src/admin/store";
import { activityLog, events, featuredContents } from "../src/db/admin-schema";
import { createMemorySessionStore } from "../src/sessions";
import { values } from "./helpers/admin-create-content-form";
import { cookieFor, env, MODERATOR } from "./helpers/member-data";
import { createMemberDataFixture, type MemberDataFixture } from "./helpers/member-data-db";
import { siteApp } from "./helpers/site-app";

const COLLEAGUE = { ...MODERATOR, userId: "100000000000000199", username: "second-moderator" };
const KEY = "01K00000000000000000000092";
const EVENT = `/admin/events/${KEY}`;
const SLOT = {
  title: "Clan night",
  body: "Friday\nat eight",
  url: "https://example.test/clan",
  is_published: "on",
  position: "2",
  starts_at: "2030-06-05 20:00:01.000123",
  ends_at: "",
};

describe.skipIf(!process.env.DATABASE_URL)("sending the same save again", () => {
  let fixture: MemberDataFixture;
  let slot = 0;
  const sessions = createMemorySessionStore();
  beforeAll(async () => {
    fixture = await createMemberDataFixture(process.env.DATABASE_URL!, { max: 4 });
  });
  afterAll(() => fixture?.dispose());
  beforeEach(async () => {
    await fixture.reset();
    await fixture.db.delete(featuredContents);
    await fixture.db.insert(events).values({
      eventKey: KEY,
      title: "Game night",
      startsAt: new Date("2030-06-01T19:00:00Z"),
      endsAt: new Date("2030-06-01T21:00:00Z"),
      timezone: "Europe/London",
      status: "published",
      location: "Voice",
    });
    const [row] = await fixture.db.insert(featuredContents).values({ title: "Old" }).returning();
    slot = row!.id;
  });

  async function post(path: string, form: Record<string, string>, actor = MODERATOR) {
    return siteApp.request(
      env.APP_URL + path,
      {
        method: "POST",
        headers: {
          cookie: await cookieFor(sessions, actor),
          origin: env.APP_URL,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams(form).toString(),
      },
      { ...env, ADMIN_DB: fixture.db, SESSION_STORE: sessions },
    );
  }
  const event = async () => (await getEvent(fixture.db, KEY))!;
  const featured = async () => (await getFeatured(fixture.db, slot))!;
  const audits = async () => (await fixture.db.select().from(activityLog)).length;
  const eventForm = async (over = {}) => ({
    ...values,
    ...over,
    saved_baseline: await eventSaveBaseline(await event()),
  });
  const slotForm = async (over = {}) => ({
    ...SLOT,
    ...over,
    saved_baseline: await featuredSaveBaseline(await featured()),
  });

  it("answers a repeated event save as saved and writes nothing", async () => {
    // The clocks go back at 02:00, so 01:30 happens twice that night.
    const form = await eventForm({
      starts_at: "2030-10-27 01:30",
      ends_at: "2030-10-27 03:00",
      description: "Bring a board\r\nand snacks",
    });
    expect((await post(EVENT, form)).status).toBe(303);
    const [saved, audited] = [await event(), await audits()];

    const again = await post(EVENT, form);
    expect(again.status).toBe(303);
    expect(again.headers.get("location")).toBe(EVENT);
    expect(await event()).toEqual(saved);
    expect(await audits()).toBe(audited);
  });

  it("answers both copies of one event save as saved when they arrive together", async () => {
    const form = await eventForm();
    const both = await Promise.all([post(EVENT, form), post(EVENT, form)]);
    expect(both.map((res) => res.status)).toEqual([303, 303]);
    expect(await audits()).toBe(1);
  });

  it("answers a repeated featured save as saved and writes nothing", async () => {
    const form = await slotForm();
    expect((await post(`/admin/featured/${slot}`, form)).status).toBe(303);
    const [saved, audited] = [await featured(), await audits()];

    const again = await post(`/admin/featured/${slot}`, form);
    expect(again.status).toBe(303);
    expect(again.headers.get("location")).toBe(`/admin/featured/${slot}`);
    expect(await featured()).toEqual(saved);
    expect(await audits()).toBe(audited);
  });

  it("still refuses when a colleague changed any value since", async () => {
    const mine = await eventForm();
    expect((await post(EVENT, mine)).status).toBe(303);
    expect((await post(EVENT, await eventForm({ capacity: "9" }), COLLEAGUE)).status).toBe(303);
    const refused = await post(EVENT, mine);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain('data-testid="stale-save"');
    expect((await event()).capacity).toBe(9);

    const slotMine = await slotForm();
    expect((await post(`/admin/featured/${slot}`, slotMine)).status).toBe(303);
    const later = await slotForm({ starts_at: "2030-06-05 20:00:01.000124" });
    expect((await post(`/admin/featured/${slot}`, later, COLLEAGUE)).status).toBe(303);
    expect((await post(`/admin/featured/${slot}`, slotMine)).status).toBe(409);
    expect((await featured()).startsAtText).toBe("2030-06-05 20:00:01.000124");
  });

  it("still refuses a repeated save the record no longer matches", async () => {
    const form = await eventForm();
    await post(EVENT, form);
    await fixture.db.update(events).set({ join_url: null }).where(eq(events.eventKey, KEY));
    expect((await post(EVENT, form)).status).toBe(409);
  });
});
