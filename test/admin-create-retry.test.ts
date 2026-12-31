import { asc } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { activityLog, events, featuredContents } from "../src/db/admin-schema";
import { createMemorySessionStore } from "../src/sessions";
import { values } from "./helpers/admin-create-content-form";
import { cookieFor, env, MODERATOR } from "./helpers/member-data";
import { createMemberDataFixture, type MemberDataFixture } from "./helpers/member-data-db";
import { siteApp } from "./helpers/site-app";

const COLLEAGUE = { ...MODERATOR, userId: "100000000000000199", username: "second-moderator" };
const SLOT = {
  title: "Clan night",
  body: "Friday at eight",
  url: "https://example.test/clan",
  is_published: "on",
  position: "2",
  starts_at: "2030-06-05 20:00",
  ends_at: "",
};

describe.skipIf(!process.env.DATABASE_URL)("sending a create form again", () => {
  let fixture: MemberDataFixture;
  const sessions = createMemorySessionStore();
  beforeAll(async () => {
    fixture = await createMemberDataFixture(process.env.DATABASE_URL!, { max: 4 });
  });
  afterAll(() => fixture?.dispose());
  beforeEach(async () => {
    await fixture.reset();
    await fixture.db.delete(featuredContents);
  });

  async function send(path: string, form: Record<string, string>, actor = MODERATOR) {
    const res = await siteApp.request(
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
    expect(res.status).toBe(303);
    return res.headers.get("location");
  }
  const eventRows = () => fixture.db.select().from(events).orderBy(asc(events.id));
  const slots = () => fixture.db.select().from(featuredContents);
  const auditCount = async () => (await fixture.db.select().from(activityLog)).length;

  it("opens the weekly series it already created", async () => {
    const first = await send("/admin/events", values);
    const audited = await auditCount();
    expect(await send("/admin/events", values)).toBe(first);
    expect((await eventRows()).map((row) => row.recurrenceIndex)).toEqual([1, 2, 3]);
    expect(await auditCount()).toBe(audited);
  });

  it("creates one event when both copies arrive together", async () => {
    const single = { ...values, recurrence_frequency: "", recurrence_count: "" };
    const [a, b] = await Promise.all([
      send("/admin/events", single),
      send("/admin/events", single),
    ]);
    expect(a).toBe(b);
    expect(await eventRows()).toHaveLength(1);
  });

  it("opens the featured slot it already created", async () => {
    const [a, b] = await Promise.all([
      send("/admin/featured", SLOT),
      send("/admin/featured", SLOT),
    ]);
    expect(a).toBe(b);
    expect(await send("/admin/featured", SLOT)).toBe(a);
    expect((await slots()).map((row) => row.isPublished)).toEqual([true]);
  });

  it("still creates what is not the same form sent again", async () => {
    await send("/admin/events", values);
    await send("/admin/events", { ...values, recurrence_count: "4" });
    await send("/admin/events", values, COLLEAGUE);
    await send("/admin/featured", SLOT);
    await send("/admin/featured", { ...SLOT, url: "" });
    await send("/admin/featured", SLOT, COLLEAGUE);
    expect((await eventRows()).filter((row) => row.recurrenceIndex === 1)).toHaveLength(3);
    expect(await slots()).toHaveLength(3);

    const hourAgo = new Date(Date.now() - 3600_000);
    await fixture.db.update(events).set({ createdAt: hourAgo });
    await fixture.db.update(featuredContents).set({ createdAt: hourAgo });
    await send("/admin/events", values);
    await send("/admin/featured", SLOT);
    expect((await eventRows()).filter((row) => row.recurrenceIndex === 1)).toHaveLength(4);
    expect(await slots()).toHaveLength(4);
  });
});
