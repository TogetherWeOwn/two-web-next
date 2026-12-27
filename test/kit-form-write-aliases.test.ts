import { afterEach, expect, it, vi } from "vitest";

import { createMemorySessionStore } from "../src/sessions";
import { takeExpiredWrite } from "../src/write-recovery";
import { cookieFor, env, EVENT_KEY, MEMBER, MODERATOR, seed, SUBJECT } from "./helpers/member-data";
import { createMemberDataFixture } from "./helpers/member-data-db";
import site from "./helpers/site-app";

afterEach(() => vi.restoreAllMocks());

const event = "/admin/events/" + EVENT_KEY;

it.each([
  ["POST", "/admin/ev%65nts", "/admin/events/new"],
  ["POST", event + "/%64uplicate", event],
  ["POST", event + "/pu%62lish", event],
  ["POST", event + "/ca%6ecel", event],
  ["POST", event + "/rsvp%2dpause", event],
  ["POST", event + "/rsvp%2dreopen", event],
  ["POST", "/admin/fea%74ured", "/admin/featured/new"],
  ["POST", "/admin/featured/%31/de%6cete", "/admin/featured"],
  ["PATCH", "/admin/affiliate-programs/g%6fg", "/admin"],
  ["POST", "/members/%2F", "/profile"],
  ["PATCH", "/members/%E0%A4%A", "/profile"],
] as const)("keeps the guest destination for %s %s", async (method, path, next) => {
  const submit = (origin: string) =>
    site.request(path, { method, headers: { origin }, body: new URLSearchParams() }, env);
  const refused = await submit("https://other.invalid");
  expect(refused.status).toBe(403);
  expect(refused.headers.has("set-cookie")).toBe(false);
  const guest = await submit(env.APP_URL);
  expect(guest.status).toBe(303);
  expect(guest.headers.get("location")).toBe("/auth/recover?next=" + encodeURIComponent(next));
  expect(guest.headers.get("cache-control")).toContain("no-store");
  const cookie = guest.headers.get("set-cookie")!;
  expect(
    (await takeExpiredWrite(new Request(env.APP_URL, { headers: { cookie } }), env.SESSION_SECRET))
      ?.next,
  ).toBe(next);
});

it("refuses profile changes on unusual keys", async () => {
  const store = createMemorySessionStore();
  const cookie = await cookieFor(store, SUBJECT);
  for (const method of ["POST", "PATCH"]) {
    for (const id of ["%2F", "__data.json", "%5F_data.json", "%E0%A4%A"]) {
      const response = await site.request(
        "/members/" + id,
        {
          method,
          headers: { origin: env.APP_URL, cookie, accept: "application/json" },
        },
        { ...env, SESSION_STORE: store },
      );
      expect(response.status, id).toBe(403);
      expect(response.headers.get("cache-control"), id).toBe("private, no-store");
      expect(response.headers.has("set-cookie")).toBe(false);
    }
  }
});

it("refuses a signed alias without a session store", async () => {
  const cookie = await cookieFor(createMemorySessionStore(), SUBJECT);
  const response = await site.request(
    "/mem%62ers/" + SUBJECT.userId,
    { method: "PATCH", headers: { origin: env.APP_URL, cookie, accept: "application/json" } },
    env,
  );
  expect(response.status).toBe(503);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.has("set-cookie")).toBe(false);
});

it("refuses a signed moderator encoded event form without a session store", async () => {
  const cookie = await cookieFor(createMemorySessionStore(), MODERATOR);
  const submit = (bindings: Parameters<typeof site.request>[2]) =>
    site.request(
      "/admin/ev%65nts",
      {
        method: "POST",
        headers: { origin: env.APP_URL, cookie },
        body: new URLSearchParams(),
      },
      bindings,
    );
  const unavailable = await submit(env);
  expect(unavailable.status).toBe(503);
  expect(unavailable.headers.get("location")).toBeNull();
  expect(unavailable.headers.get("cache-control")).toContain("no-store");
  expect(unavailable.headers.has("set-cookie")).toBe(false);

  const expired = await submit({ ...env, SESSION_STORE: createMemorySessionStore() });
  expect(expired.status).toBe(303);
  expect(expired.headers.get("location")).toBe("/auth/recover?next=%2Fadmin%2Fevents%2Fnew");
});

it.skipIf(!process.env.DATABASE_URL)(
  "applies only the intended moderator writes and records their actor and target",
  async () => {
    const fixture = await createMemberDataFixture(process.env.DATABASE_URL!);
    try {
      await seed(fixture.db);
      const store = createMemorySessionStore();
      const member = await cookieFor(store, MEMBER);
      const moderator = await cookieFor(store, MODERATOR);
      const submit = async (
        path: string,
        fields: Record<string, string> = {},
        cookie = moderator,
      ) => {
        const patch = path.includes("affiliate-programs");
        const response = await site.request(
          path,
          {
            method: patch ? "PATCH" : "POST",
            headers: {
              origin: env.APP_URL,
              cookie,
              ...(patch && { "content-type": "application/json" }),
            },
            body: patch ? JSON.stringify(fields) : new URLSearchParams(fields),
          },
          { ...env, SESSION_STORE: store, ADMIN_DB: fixture.db },
        );
        expect(response.headers.has("set-cookie"), path).toBe(false);
        expect(response.headers.get("cache-control"), path).toContain("no-store");
        return response;
      };
      for (const path of [
        event + "/rsvp%2dpause",
        "/admin/fea%74ured",
        "/admin/affiliate-programs/%70robe",
      ]) {
        expect((await submit(path, {}, member)).status, path).toBe(403);
      }
      for (const path of [
        event + "/rsvp%252dpause",
        event + "%2Frsvp-pause",
        event + "/rsvp%2dpause/",
        "/admin/events/__data.json",
        "/admin/featured/%5F_data.json",
        "/admin/affiliate-programs/__data.json",
        "/admin/affiliate-programs/%2570robe",
        "/admin/affiliate-programs/probe%2F",
      ]) {
        expect((await submit(path)).status, path).toBe(404);
      }
      const invalid = await submit("/admin/ev%65nts", { title: "Unpublished draft" });
      expect(invalid.status).toBe(422);
      expect(await invalid.text()).toContain("Unpublished draft");
      expect(await fixture.client`select * from activity_log`).toEqual([]);
      const paused = await submit(event.replace("01", "%301") + "/rsvp%2dpause");
      expect(paused.status).toBe(303);
      expect(paused.headers.get("location")).toBe(event);
      expect(await fixture.client`select rsvp_open from events`).toEqual([{ rsvp_open: false }]);
      expect((await submit(event + "/%72svp-reopen")).status).toBe(303);
      expect(await fixture.client`select rsvp_open from events`).toEqual([{ rsvp_open: true }]);
      const featured = await submit("/admin/fea%74ured", { title: "Game night" });
      expect(featured.status).toBe(303);
      const [row] = await fixture.client`select id, title from featured_contents`;
      expect(row!.title).toBe("Game night");
      const id = String(row!.id);
      expect(featured.headers.get("location")).toBe("/admin/featured/" + id);
      const encoded = Array.from(id, (digit) => "%3" + digit).join("");
      const twice = encoded.replaceAll("%", "%25");
      expect((await submit("/admin/featured/" + twice + "/delete")).status).toBe(404);
      expect((await submit("/admin/featured/" + encoded + "/%64elete")).status).toBe(303);
      expect(await fixture.client`select id from featured_contents`).toEqual([]);
      const affiliate = await submit("/admin/affiliate-programs/%70robe", { name: "Probe" });
      expect(affiliate.status).toBe(200);
      expect(await affiliate.json()).toMatchObject({
        program: { storeKey: "probe", name: "Probe" },
      });
      expect(
        await fixture.client`select subject_type, subject_id, causer_id from activity_log order by id`,
      ).toEqual(
        [
          ["Event", EVENT_KEY],
          ["Event", EVENT_KEY],
          ["FeaturedContent", id],
          ["FeaturedContent", id],
          ["StoreAffiliateConfig", "probe"],
        ].map(([subject_type, subject_id]) => ({
          subject_type,
          subject_id,
          causer_id: MODERATOR.userId,
        })),
      );
      expect(await fixture.client`select id from member_data_access_logs`).toEqual([]);
    } finally {
      await fixture.dispose();
    }
  },
);
