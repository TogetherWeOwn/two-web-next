import { serializeSigned } from "hono/utils/cookie";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import app from "./helpers/site-app";
import { getEvent } from "../src/admin/store";
import { newEventKey } from "../src/admin/validation";
import { activityLog, events } from "../src/db/admin-schema";
import { databaseOptions } from "../src/db/connection";
import type { Env } from "../src/env";
import type { QueueMessage } from "../src/jobs/types";
import { uniqueKey } from "../src/jobs/sync-event";
import { createMemorySessionStore, hashToken, newSessionToken } from "../src/sessions";
import {
  createMemberDataFixture,
  testDatabaseUrl,
  type MemberDataFixture,
} from "./helpers/member-data-db";

type TrackedSync = Extract<QueueMessage, { kind: "sync-event" }>;

vi.mock("postgres", async () => {
  const actual = await vi.importActual<{ default: typeof postgres }>("postgres");
  return { ...actual, default: vi.fn(actual.default) };
});

const APP_URL = "https://next.example.test";
const SESSION_SECRET = "test-session-secret-at-least-32-bytes-long";
const MOD_ID = "100000000000000111";
const MEMBER_ID = "100000000000000112";

const store = createMemorySessionStore();
const baseEnv = {
  APP_URL,
  SESSION_SECRET,
  SESSION_STORE: store,
  DISCORD_CLIENT_ID: "client-id",
  DISCORD_GUILD_ID: "326474832151838730",
  DISCORD_INVITE_URL: "https://discord.gg/invite",
  DISCORD_CLIENT_SECRET: "client-secret",
  DISCORD_BOT_TOKEN: "bot-token",
} as Env;

async function cookie(moderator: boolean): Promise<string> {
  const token = newSessionToken();
  const userId = moderator ? MOD_ID : MEMBER_ID;
  await store.create({
    tokenHash: await hashToken(token),
    userId,
    username: userId,
    avatar: null,
    member: true,
    moderator,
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

type Action = "publish" | "cancel" | "duplicate" | "rsvp-pause" | "rsvp-reopen";

describe.skipIf(!process.env.DATABASE_URL)(
  "event write member-denied matrix (agent-testdb)",
  () => {
    let fixture: MemberDataFixture;
    let realPostgres: typeof postgres;
    const sent: TrackedSync[] = [];
    const env = {
      ...baseEnv,
      get ADMIN_DB() {
        return fixture.db;
      },
      get DATABASE_URL() {
        return process.env.DATABASE_URL;
      },
      SYNC_EVENT_QUEUE: { send: async (m: unknown) => void sent.push(m as TrackedSync) },
    } as unknown as Env;

    beforeAll(async () => {
      realPostgres = (await vi.importActual<{ default: typeof postgres }>("postgres")).default;
      vi.mocked(postgres).mockImplementation(realPostgres);
      fixture = await createMemberDataFixture(process.env.DATABASE_URL!);
      vi.mocked(postgres).mockImplementation(((raw: string, opts: postgres.Options<{}> = {}) => {
        const safe = testDatabaseUrl(raw);
        return realPostgres(safe.href, {
          ...opts,
          password: () => safe.password,
          connection: { ...opts.connection, search_path: fixture.schemaName },
        });
      }) as typeof postgres);
    });
    beforeEach(async () => {
      await fixture.reset();
      await fixture.client`delete from web_throttle_hits`;
      await fixture.client`delete from queue_jobs`;
      await fixture.client`delete from job_unique_locks`;
      sent.length = 0;
    });
    afterAll(async () => {
      if (realPostgres) vi.mocked(postgres).mockImplementation(realPostgres);
      await fixture?.dispose();
    });

    const seed = async (over: Partial<typeof events.$inferInsert> = {}) => {
      const [row] = await fixture.db
        .insert(events)
        .values({
          eventKey: newEventKey(),
          title: "Denied matrix night",
          startsAt: new Date("2099-01-01T20:00:00Z"),
          endsAt: new Date("2099-01-01T22:00:00Z"),
          timezone: "UTC",
          location: "Voice",
          status: "draft",
          ...over,
        })
        .returning();
      return row!;
    };
    const seedFor = (action: Action) =>
      action === "publish"
        ? seed({ status: "draft" })
        : action === "rsvp-reopen"
          ? seed({ status: "published", rsvpOpen: false })
          : seed({ status: "published" });
    const post = async (action: Action, moderator: boolean, key: string) =>
      app.request(
        `/events/${key}/${action}`,
        {
          method: "POST",
          headers: {
            cookie: await cookie(moderator),
            origin: APP_URL,
            "content-type": "application/json",
          },
        },
        env,
      );

    it.each(["publish", "cancel", "duplicate", "rsvp-pause", "rsvp-reopen"] as const)(
      "member POST %s returns JSON 403 with zero mutations and no write-back",
      async (action) => {
        const row = await seedFor(action);
        const before = await getEvent(fixture.db, row.eventKey);
        const res = await app.request(
          `/events/${row.eventKey}/${action}`,
          {
            method: "POST",
            headers: {
              cookie: await cookie(false),
              origin: APP_URL,
              "content-type": "application/json",
            },
          },
          env,
        );
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: "forbidden", request_id: expect.any(String) });
        expect(await getEvent(fixture.db, row.eventKey)).toEqual(before);
        expect(await fixture.db.select().from(activityLog)).toEqual([]);
        expect(sent).toEqual([]);
      },
    );

    it("member POST to a missing key still 403s at the gate instead of 404", async () => {
      const res = await app.request(
        `/events/${"0".repeat(26)}/publish`,
        {
          method: "POST",
          headers: {
            cookie: await cookie(false),
            origin: APP_URL,
            "content-type": "application/json",
          },
        },
        env,
      );
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden", request_id: expect.any(String) });
      expect(sent).toEqual([]);
    });

    it("moderator control: publish moves a draft to published with a write-back", async () => {
      const row = await seed({ status: "draft" });
      const res = await app.request(
        `/events/${row.eventKey}/publish`,
        {
          method: "POST",
          headers: {
            cookie: await cookie(true),
            origin: APP_URL,
            "content-type": "application/json",
          },
        },
        env,
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        data: { event_key: row.eventKey, status: "published" },
      });
      expect((await getEvent(fixture.db, row.eventKey))?.status).toBe("published");
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ kind: "sync-event", eventKey: row.eventKey });
      expect(await fixture.db.select().from(activityLog)).toHaveLength(1);
    });

    it("the same moderator can reopen a paused event after rollback", async () => {
      const row = await seed({ status: "published" });
      const headers = {
        cookie: await cookie(true),
        origin: APP_URL,
        "content-type": "application/json",
      };
      for (const [action, flag, open, auditCount] of [
        ["rsvp-pause", undefined, false, 1],
        ["rsvp-reopen", "false", true, 2],
      ] as const) {
        const res = await app.request(
          `/events/${row.eventKey}/${action}`,
          { method: "POST", headers },
          { ...env, KIT_ROUTE_EVENT_WRITES: flag },
        );
        expect(res.status).toBe(200);
        expect(res.headers.get("x-two-renderer")).toBe(flag ? null : "kit");
        expect(await res.json()).toMatchObject({
          data: { event_key: row.eventKey, rsvp_open: open },
        });
        expect((await getEvent(fixture.db, row.eventKey))?.rsvpOpen).toBe(open);
        expect(await fixture.db.select().from(activityLog)).toHaveLength(auditCount);
      }
    });

    it("moderator control: pause flips rsvp_open with a write-back", async () => {
      const row = await seed({ status: "published" });
      const res = await app.request(
        `/events/${row.eventKey}/rsvp-pause`,
        {
          method: "POST",
          headers: {
            cookie: await cookie(true),
            origin: APP_URL,
            "content-type": "application/json",
          },
        },
        env,
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        data: { event_key: row.eventKey, rsvp_open: false },
      });
      expect((await getEvent(fixture.db, row.eventKey))?.rsvpOpen).toBe(false);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ kind: "sync-event", eventKey: row.eventKey });
      expect(await fixture.db.select().from(activityLog)).toHaveLength(1);
    });

    it("moderator control: cancel moves published to cancelled with a write-back", async () => {
      const row = await seed({ status: "published" });
      const res = await app.request(
        `/events/${row.eventKey}/cancel`,
        {
          method: "POST",
          headers: {
            cookie: await cookie(true),
            origin: APP_URL,
            "content-type": "application/json",
          },
        },
        env,
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        data: { event_key: row.eventKey, status: "cancelled" },
      });
      expect((await getEvent(fixture.db, row.eventKey))?.status).toBe("cancelled");
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ kind: "sync-event", eventKey: row.eventKey });
      expect(sent[0]?.jobId).toMatch(/^[0-9a-f-]{36}$/i);
      expect(await fixture.client`select job_id, key from queue_jobs`).toEqual([
        { job_id: sent[0]?.jobId, key: uniqueKey(row.eventKey) },
      ]);
      expect(await fixture.db.select().from(activityLog)).toHaveLength(1);
    });

    it("moderator control: reopen restores rsvp_open with a write-back", async () => {
      const row = await seed({ status: "published", rsvpOpen: false });
      const res = await app.request(
        `/events/${row.eventKey}/rsvp-reopen`,
        {
          method: "POST",
          headers: {
            cookie: await cookie(true),
            origin: APP_URL,
            "content-type": "application/json",
          },
        },
        env,
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        data: { event_key: row.eventKey, rsvp_open: true },
      });
      expect((await getEvent(fixture.db, row.eventKey))?.rsvpOpen).toBe(true);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ kind: "sync-event", eventKey: row.eventKey });
      expect(sent[0]?.jobId).toMatch(/^[0-9a-f-]{36}$/i);
      expect(await fixture.client`select job_id, key from queue_jobs`).toEqual([
        { job_id: sent[0]?.jobId, key: uniqueKey(row.eventKey) },
      ]);
      expect(await fixture.db.select().from(activityLog)).toHaveLength(1);
    });

    it("refused cancel on a cancelled event dispatches nothing", async () => {
      const row = await seed({ status: "cancelled" });
      const before = await getEvent(fixture.db, row.eventKey);
      const res = await app.request(
        `/events/${row.eventKey}/cancel`,
        {
          method: "POST",
          headers: {
            cookie: await cookie(true),
            origin: APP_URL,
            "content-type": "application/json",
          },
        },
        env,
      );
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({
        error: "invalid",
        fields: { status: expect.stringContaining("stays cancelled") },
      });
      expect(await getEvent(fixture.db, row.eventKey)).toEqual(before);
      expect(await fixture.db.select().from(activityLog)).toEqual([]);
      expect(sent).toEqual([]);
      expect(await fixture.client`select job_id from queue_jobs`).toEqual([]);
    });

    it("refused reopen on a draft dispatches nothing", async () => {
      const row = await seed({ status: "draft" });
      const before = await getEvent(fixture.db, row.eventKey);
      const res = await app.request(
        `/events/${row.eventKey}/rsvp-reopen`,
        {
          method: "POST",
          headers: {
            cookie: await cookie(true),
            origin: APP_URL,
            "content-type": "application/json",
          },
        },
        env,
      );
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({
        error: "invalid",
        fields: { rsvp_open: expect.stringContaining("Only published events") },
      });
      expect(await getEvent(fixture.db, row.eventKey)).toEqual(before);
      expect(await fixture.db.select().from(activityLog)).toEqual([]);
      expect(sent).toEqual([]);
      expect(await fixture.client`select job_id from queue_jobs`).toEqual([]);
    });

    it("forwards declared action posts without a local helper", async () => {
      const row = await seed({ status: "draft" });
      const res = await post("publish", false, row.eventKey);
      expect(res.status).toBe(403);
      expect(await getEvent(fixture.db, row.eventKey)).toMatchObject({ status: "draft" });
    });
  },
);
