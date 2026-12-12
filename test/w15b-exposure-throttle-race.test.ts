// route-inventory: GET /auth/discord
// route-inventory: GET /auth/discord/callback
// route-inventory: GET /join/discord
// route-inventory: GET /join/callback
// route-inventory: POST /events
// route-inventory: PATCH /events/:key
// route-inventory: POST /events/:key/publish
// route-inventory: POST /events/:key/cancel
// route-inventory: GET /events.json
// route-inventory: PATCH /members/:user
import { serializeSigned } from "hono/utils/cookie";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import app from "./app";
import { events } from "../src/db/admin-schema";
import { profiles, users } from "../src/db/schema";
import type { Env } from "../src/env";
import { createDbProfileStore } from "../src/profiles/store";
import {
  createMemorySessionStore,
  hashToken,
  newSessionToken,
  type SessionStore,
  type Sql,
} from "../src/sessions";
import { createMemberDataFixture, type MemberDataFixture } from "./helpers/member-data-db";
import { withThrottleTx } from "./helpers/throttle-tx-double";

const SESSION_SECRET = "test-session-secret-at-least-32-bytes-long";
const APP_URL = "https://next.example.test";

const baseEnv = {
  APP_URL,
  DISCORD_CLIENT_ID: "client-id",
  DISCORD_GUILD_ID: "326474832151838730",
  DISCORD_INVITE_URL: "https://discord.gg/invite",
  DISCORD_CLIENT_SECRET: "client-secret",
  DISCORD_BOT_TOKEN: "bot-token",
  SESSION_SECRET,
};

function fakeThrottleSql() {
  const hits: { bucket: string; at: number }[] = [];
  const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const head = strings[0] ?? "";
    if (head.includes("count(*)")) {
      const [bucket] = values as [string];
      const cutoff = Date.now() - 60_000;
      const rows = hits.filter((h) => h.bucket === bucket && h.at > cutoff);
      const wait =
        rows.length === 0
          ? 1
          : Math.max(
              1,
              Math.ceil((Math.min(...rows.map((r) => r.at)) + 60_000 - Date.now()) / 1000),
            );
      return [{ n: rows.length, wait }];
    }
    if (head.includes("INSERT INTO web_throttle_hits")) {
      hits.push({ bucket: values[0] as string, at: Date.now() });
      return [];
    }
    if (head.includes("DELETE FROM web_throttle_hits")) return [];
    if (head.includes("INSERT INTO join_attempts")) return [];
    throw new Error(`fakeThrottleSql: unexpected statement: ${head.slice(0, 80)}`);
  }) as unknown as Sql;
  return withThrottleTx(sql);
}

function isolatedThrottle() {
  const loginSql = fakeThrottleSql();
  const joinSql = fakeThrottleSql();
  const store = createMemorySessionStore();
  const env = {
    ...baseEnv,
    SESSION_STORE: store,
    THROTTLE_STORE: async () => loginSql,
    JOIN_DEPS: { store: async () => joinSql },
  } as unknown as Env;
  return { env };
}

async function cookieFor(
  store: SessionStore,
  row: { userId: string; member: boolean; moderator: boolean },
): Promise<string> {
  const token = newSessionToken();
  await store.create({
    tokenHash: await hashToken(token),
    userId: row.userId,
    username: row.userId,
    avatar: null,
    member: row.member,
    moderator: row.moderator,
    expiresAt: new Date(Date.now() + 3600_000),
  });
  return (
    await serializeSigned("__Host-two_session", token, SESSION_SECRET, {
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "Lax",
    })
  ).split(";")[0]!;
}

const MOD = { userId: "100000000000000111", member: true, moderator: true };
const MEMBER = { userId: "100000000000000112", member: true, moderator: false };

describe("OAuth throttle envelope (DB-free)", () => {
  const routes = [
    { name: "login redirect", path: "/auth/discord", budget: 10, success: 302 },
    {
      name: "login callback",
      path: "/auth/discord/callback?code=stale&state=wrong",
      budget: 10,
      success: 302,
    },
    { name: "join redirect", path: "/join/discord", budget: 10, success: 302 },
    {
      name: "join callback",
      path: "/join/callback?code=stale&state=wrong",
      budget: 10,
      success: 200,
    },
  ] as const;

  it.each(routes)("$name: budget then the one 429 envelope", async ({ path, budget, success }) => {
    const { env } = isolatedThrottle();
    for (let i = 0; i < budget; i++) {
      expect((await app.request(path, {}, env)).status, `hit ${i + 1}`).toBe(success);
    }
    const limited = await app.request(path, { headers: { accept: "application/json" } }, env);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toMatch(/^[1-9]\d*$/);
    const body = (await limited.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      "code",
      "message",
      "next",
      "reason",
      "request_id",
      "retry_after",
    ]);
    expect(body).toMatchObject({ reason: "rate_limited" });
    expect(body.request_id).toBe(limited.headers.get("x-request-id"));
    expect(typeof body.message).toBe("string");
    expect((body.message as string).length).toBeGreaterThan(0);
    expect(body.retry_after).toBe(Number(limited.headers.get("retry-after")));
    const text = JSON.stringify(body);
    expect(text).not.toContain("discord.com");
    expect(text).not.toContain("ThrottleRequestsException");
  });

  it("renders the branded browser 429 page without a stack", async () => {
    const { env } = isolatedThrottle();
    const path = "/auth/discord/callback?code=stale&state=wrong";
    for (let i = 0; i < 10; i++) await app.request(path, {}, env);
    const res = await app.request(path, { headers: { accept: "text/html" } }, env);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toMatch(/^[1-9]\d*$/);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("Slow down a little");
    expect(html).toContain('data-testid="error-invite"');
    expect(html).toContain('href="https://discord.gg/invite"');
    expect(html).not.toContain('href="/auth/discord"');
    expect(html).toContain('name="robots" content="noindex, nofollow"');
    expect(html).not.toContain("ThrottleRequestsException");
  });
});

describe("moderator-write exposure matrix (DB-free)", () => {
  const writes = [
    ["POST", "/events"],
    ["PATCH", "/events/01AAAAAAAAAAAAAAAAAAAAAAAA"],
    ["POST", "/events/01AAAAAAAAAAAAAAAAAAAAAAAA/publish"],
    ["POST", "/events/01AAAAAAAAAAAAAAAAAAAAAAAA/cancel"],
    ["PATCH", "/members/100000000000000112"],
  ] as const;

  it.each(writes)(
    "guest 401, member 403, owner/moderator past the gate on %s %s",
    async (method, path) => {
      const store = createMemorySessionStore();
      const env = { ...baseEnv, SESSION_STORE: store } as unknown as Env;
      const json = {
        origin: APP_URL,
        "content-type": "application/json",
        accept: "application/json",
      };
      const call = (cookie?: string) =>
        app.request(
          path,
          {
            method,
            headers: cookie ? { ...json, cookie } : json,
            body: "{}",
          },
          env,
        );
      expect((await call()).status).toBe(401);
      const refused = path.startsWith("/members/") ? MOD : MEMBER;
      expect((await call(await cookieFor(store, refused))).status).toBe(403);
      const owner = path.startsWith("/members/") ? MEMBER : MOD;
      expect((await call(await cookieFor(store, owner))).status).toBe(503);
    },
  );

  it("a moderator cannot PATCH someone else's profile", async () => {
    const store = createMemorySessionStore();
    const env = { ...baseEnv, SESSION_STORE: store } as unknown as Env;
    const res = await app.request(
      "/members/100000000000000112",
      {
        method: "PATCH",
        headers: {
          cookie: await cookieFor(store, MOD),
          origin: APP_URL,
          "content-type": "application/json",
        },
        body: "{}",
      },
      env,
    );
    expect(res.status).toBe(403);
  });
});

describe.skipIf(!process.env.DATABASE_URL)("events.json exposure (agent-testdb)", () => {
  let fixture: MemberDataFixture;
  const store = createMemorySessionStore();
  const env = {
    ...baseEnv,
    get ADMIN_DB() {
      return fixture.db;
    },
    SESSION_STORE: store,
  } as unknown as Env;

  beforeAll(async () => {
    fixture = await createMemberDataFixture(process.env.DATABASE_URL!);
  });
  beforeEach(async () => {
    await fixture.reset();
  });
  afterAll(async () => {
    await fixture?.dispose();
  });

  const seedStatuses = async () => {
    for (const [i, status] of ["draft", "published", "cancelled", "past"].entries()) {
      await fixture.db.insert(events).values({
        eventKey: String(i + 1).padStart(26, "0"),
        title: `Game ${status}`,
        startsAt: new Date("2099-01-01T20:00:00Z"),
        endsAt: new Date("2099-01-01T22:00:00Z"),
        status,
      });
    }
  };
  const statusesOf = async (res: Response) =>
    ((await res.json()) as { data: { status: string }[] }).data.map((r) => r.status).sort();

  it("refuses a guest with 401 and no event data", async () => {
    await seedStatuses();
    const res = await app.request("/events.json", {}, env);
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain("Game published");
  });

  it("shows only published events to members", async () => {
    await seedStatuses();
    const res = await app.request(
      "/events.json",
      { headers: { cookie: await cookieFor(store, MEMBER) } },
      env,
    );
    expect(res.status).toBe(200);
    expect(await statusesOf(res)).toEqual(["published"]);
  });

  it("shows the same published events to moderators", async () => {
    await seedStatuses();
    const res = await app.request(
      "/events.json",
      { headers: { cookie: await cookieFor(store, MOD) } },
      env,
    );
    expect(res.status).toBe(200);
    expect(await statusesOf(res)).toEqual(["published"]);
  });

  it("exposes only the allowlisted fields on every row", async () => {
    await seedStatuses();
    for (const who of [MEMBER, MOD]) {
      const res = await app.request(
        "/events.json",
        { headers: { cookie: await cookieFor(store, who) } },
        env,
      );
      const { data } = (await res.json()) as { data: Record<string, unknown>[] };
      expect(data.length).toBeGreaterThan(0);
      for (const row of data) {
        expect(Object.keys(row).sort()).toEqual([
          "capacity",
          "description",
          "ends_at",
          "ends_at_local",
          "event_key",
          "game",
          "going_count",
          "going_occupancy",
          "location",
          "rsvp_open",
          "starts_at",
          "starts_at_local",
          "status",
          "synced_to_discord",
          "timezone",
          "title",
        ]);
      }
    }
  });
});

describe.skipIf(!process.env.DATABASE_URL)("profile first-save race (agent-testdb)", () => {
  let fixture: MemberDataFixture;

  beforeAll(async () => {
    fixture = await createMemberDataFixture(process.env.DATABASE_URL!, { max: 2 });
  });
  beforeEach(async () => {
    await fixture.reset();
  });
  afterAll(async () => {
    await fixture?.dispose();
  });

  it("concurrent first saves converge on exactly one row", async () => {
    const id = "100000000000000091";
    await fixture.db.insert(users).values({ id, username: "racer" });
    const store = createDbProfileStore(fixture.db);
    await Promise.all([
      store.save(id, { bio: "alpha", games: [], timezone: null }),
      store.save(id, { bio: "beta", games: [], timezone: null }),
    ]);
    const rows = await fixture.db.select().from(profiles);
    expect(rows).toHaveLength(1);
    expect(["alpha", "beta"]).toContain(rows[0]!.bio);
  });
});
