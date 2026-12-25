import { afterEach, expect, it, vi } from "vitest";
import { memberDataAccessLogs } from "../src/db/admin-schema";
import { AUTH_STATUS_COOKIE } from "../src/http/auth-status";
import { readSignedCookie } from "../src/http/signed-cookie";
import hono from "../src/index";
import { LOGIN_INTENDED_COOKIE } from "../src/return-journey";
import { SESSION_COOKIE } from "../src/session-cookie";
import { createMemorySessionStore, hashToken } from "../src/sessions";
import { cookieFor, env, MEMBER, MODERATOR, OUTSIDER, seed, SUBJECT } from "./helpers/member-data";
import { createMemberDataFixture } from "./helpers/member-data-db";
import site from "./helpers/site-app";

afterEach(() => vi.restoreAllMocks());

async function visit(path: string, init: RequestInit = {}, bindings: object = {}) {
  const fallback = vi.spyOn(hono, "fetch");
  const response = await site.request(path, init, { ...env, ...bindings });
  expect(fallback, path).not.toHaveBeenCalled();
  if (!path.endsWith("/__data.json") || response.status !== 200) {
    expect(response.headers.get("x-two-renderer")).toBe("kit");
    expect(response.headers.get("cache-control")).toContain("no-store");
  }
  if (init.method === "HEAD") expect(await response.text()).toBe("");
  return response;
}

function signed(cookie: string, name: string) {
  const request = new Request(env.APP_URL, { headers: { cookie } });
  return readSignedCookie(request, name, env.SESSION_SECRET);
}

it.each(["/admin/nope", "/members/123/", "/leaderboards/members"])(
  "keeps the original destination and rejects unsafe methods on %s",
  async (path) => {
    const target = path + "?q=games%20night";
    for (const method of ["GET", "HEAD"]) {
      const guest = await visit(target, { method });
      expect(guest.status).toBe(302);
      expect(guest.headers.get("location")).toBe("/auth/discord");
      expect(await signed(guest.headers.get("set-cookie")!, LOGIN_INTENDED_COOKIE)).toBe(target);
    }
    for (const [origin, status, error] of [
      [env.APP_URL, 401, "unauthenticated"],
      ["https://foreign.example", 403, "cross_origin"],
    ] as const) {
      const reply = await visit(path, {
        method: "PUT",
        headers: { origin, accept: "application/json" },
      });
      expect(reply.status).toBe(status);
      expect(reply.headers.has("set-cookie")).toBe(false);
      expect(await reply.json()).toMatchObject({
        error,
        request_id: reply.headers.get("x-request-id"),
      });
    }
  },
);

it("sends an expired moderator back through login without renewing the old session", async () => {
  const store = createMemorySessionStore();
  const cookie = await cookieFor(store, MODERATOR);
  await store.revoke(await hashToken((await signed(cookie, SESSION_COOKIE))!));
  const path = "/admin/nope";
  const result = await visit(path, { headers: { cookie } }, { SESSION_STORE: store });
  expect(result.status).toBe(302);
  expect(result.headers.get("location")).toBe("/auth/discord");
  expect(result.headers.getSetCookie()).toHaveLength(1);
  expect(await signed(result.headers.get("set-cookie")!, LOGIN_INTENDED_COOKIE)).toBe(path);
});

it.each(["/admin/nope/__data.json", "/members/__data.json"])(
  "preserves Kit’s guest data redirect on %s",
  async (path) => {
    const response = await visit(path);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ type: "redirect", location: "/auth/discord" });
  },
);

it.each(["/members", "/members/", "/%6dembers/"])(
  "keeps retired %s public without touching a session",
  async (path) => {
    const store = createMemorySessionStore();
    const cookie = await cookieFor(store, MEMBER);
    const read = vi.spyOn(store, "get");
    for (const method of ["GET", "HEAD"]) {
      const response = await visit(path, { method, headers: { cookie } }, { SESSION_STORE: store });
      expect(response.status).toBe(404);
      expect(response.headers.has("set-cookie")).toBe(false);
    }
    expect(read).not.toHaveBeenCalled();
  },
);

it.each([
  ["/admin/nope", MODERATOR, null],
  ["/admin/nope/__data.json", MODERATOR, null],
  ["/members/123/", MEMBER, null],
  ["/members/__data.json", MEMBER, null],
  ["/admin/events/create", MODERATOR, "/admin/events/new"],
  ["/%61dmin/events/create", MODERATOR, "/admin/events/new"],
  ["/admin/events/a%2Fb/edit", MODERATOR, "/admin/events/a%2Fb"],
] as const)(
  "rotates once on GET and never on HEAD or grace for %s",
  async (path, actor, location) => {
    const store = createMemorySessionStore();
    const cookie = await cookieFor(store, actor);
    const old = await hashToken((await signed(cookie, SESSION_COOKIE))!);
    for (const [method, refresh] of [
      ["HEAD", false],
      ["GET", true],
      ["GET", false],
    ] as const) {
      const response = await visit(path, { method, headers: { cookie } }, { SESSION_STORE: store });
      expect(response.status).toBe(location ? 301 : 404);
      expect(response.headers.get("location")).toBe(location);
      const cookies = response.headers.getSetCookie();
      if (!refresh) {
        expect(cookies).toEqual([]);
        if (method === "HEAD") expect(await store.statusHash(old)).toBe(old);
        continue;
      }
      const jar = cookies.map((line) => line.split(";")[0]).join("; ");
      const next = await hashToken((await signed(jar, SESSION_COOKIE))!);
      expect(await store.statusHash(old)).toBeNull();
      expect(await store.statusHash(next)).toBe(old);
      expect(await signed(jar, AUTH_STATUS_COOKIE)).toBe(actor === MEMBER ? old : null);
    }
  },
);

it.each([
  ["/admin/nope", MODERATOR, MEMBER],
  ["/members/123/", MEMBER, OUTSIDER],
] as const)("rechecks access after losing a rotation race on %s", async (path, actor, demoted) => {
  const store = createMemorySessionStore();
  const cookie = await cookieFor(store, actor);
  const rotate = store.rotate;
  vi.spyOn(store, "rotate").mockImplementationOnce(async (old, next) => {
    await rotate(old, { ...next, member: demoted.member, moderator: demoted.moderator });
    return false;
  });
  const result = await visit(
    path,
    { headers: { cookie, accept: "application/json" } },
    { SESSION_STORE: store },
  );
  expect(result.status).toBe(403);
  expect(result.headers.has("set-cookie")).toBe(false);
  expect(await result.json()).toMatchObject({ error: "forbidden" });
});

it.skipIf(!process.env.DATABASE_URL)(
  "audits only the actual member read, never the ID in a miss",
  async () => {
    const fixture = await createMemberDataFixture(process.env.DATABASE_URL!);
    try {
      await seed(fixture.db);
      const store = createMemorySessionStore();
      const bindings = { SESSION_STORE: store, ADMIN_DB: fixture.db };
      const path = "/members/" + SUBJECT.userId;
      for (const [url, status] of [
        [path + "/", 404],
        [path, 200],
      ] as const) {
        const cookie = await cookieFor(store, MEMBER);
        const response = await visit(url, { headers: { cookie } }, bindings);
        expect(response.status).toBe(status);
        expect((await response.text()).includes(SUBJECT.username)).toBe(status === 200);
      }
      expect(await fixture.db.select().from(memberDataAccessLogs)).toMatchObject([
        { viewerUserId: MEMBER.userId, subjectUserIds: [SUBJECT.userId], route: "profiles.show" },
      ]);
    } finally {
      await fixture.dispose();
    }
  },
);

it.skipIf(!process.env.DATABASE_URL)(
  "audits affiliate reads through literal and encoded bookmarks and refuses a failed audit",
  async () => {
    const fixture = await createMemberDataFixture(process.env.DATABASE_URL!);
    try {
      await seed(fixture.db);
      const store = createMemorySessionStore();
      const bindings = { SESSION_STORE: store, ADMIN_DB: fixture.db };
      const path = "/admin/affiliate-programs";
      const alias = "/%61dmin/affiliate%2Dprograms";
      const get = async (url: string, method = "GET", actor = MODERATOR) =>
        visit(
          url,
          {
            method,
            headers: { cookie: await cookieFor(store, actor), accept: "application/json" },
          },
          bindings,
        );
      expect((await get(alias, "GET", MEMBER)).status).toBe(403);
      expect(await fixture.db.select().from(memberDataAccessLogs)).toEqual([]);
      const canonical = await get(path);
      expect(canonical.status).toBe(200);
      const data = await canonical.json();
      expect(data).toMatchObject({
        programs: expect.arrayContaining([expect.objectContaining({ storeKey: "2game" })]),
      });
      expect(await (await get(alias)).json()).toEqual(data);
      expect((await get(alias, "HEAD")).status).toBe(200);
      const logs = await fixture.db.select().from(memberDataAccessLogs);
      expect(logs).toHaveLength(3);
      for (const row of logs)
        expect(row).toMatchObject({
          viewerUserId: MODERATOR.userId,
          subjectUserIds: [],
          route: "admin.affiliate-programs.index",
          resource: "store_affiliate_configs",
          action: "list",
        });
      await fixture.client`alter table member_data_access_logs rename to unavailable_access_logs`;
      const refused = await get(alias);
      expect(refused.status).toBe(503);
      expect(await refused.json()).toMatchObject({ error: "db_unavailable" });
    } finally {
      await fixture.dispose();
    }
  },
);

it.each(["/admin/nope", "/members/wrong/"])(
  "refuses a session outage on %s without setting a replacement cookie",
  async (path) => {
    const store = createMemorySessionStore();
    const cookie = await cookieFor(store, MODERATOR);
    vi.spyOn(store, "get").mockRejectedValueOnce(new Error("offline"));
    const response = await visit(
      path,
      { headers: { cookie, accept: "application/json" } },
      { SESSION_STORE: store },
    );
    expect(response.status).toBe(503);
    expect(response.headers.has("set-cookie")).toBe(false);
    expect(response.headers.get("retry-after")).toBe("60");
    expect(await response.json()).toMatchObject({
      error: "db_unavailable",
      request_id: response.headers.get("x-request-id"),
    });
  },
);

it.each([
  ["/admin/nope", MODERATOR],
  ["/members/123/", MEMBER],
] as const)("does not reissue a session revoked while serving %s", async (path, actor) => {
  const store = createMemorySessionStore();
  const cookie = await cookieFor(store, actor);
  const rotate = store.rotate;
  vi.spyOn(store, "rotate").mockImplementationOnce(async (old, next) => {
    const changed = await rotate(old, next);
    await store.revoke(next.tokenHash);
    return changed;
  });
  const result = await visit(path, { headers: { cookie } }, { SESSION_STORE: store });
  expect(store.rotate).toHaveBeenCalledOnce();
  expect(result.status).toBe(404);
  expect(result.headers.getSetCookie()).toEqual([]);
});
