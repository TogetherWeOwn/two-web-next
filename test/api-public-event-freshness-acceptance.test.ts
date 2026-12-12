// route-inventory: GET /api/public/events
// route-inventory: GET /api/public/events/:key
// route-inventory: GET /api/public/community
// route-inventory: GET /api/public/join
// route-inventory: GET /openapi.json
// route-inventory: POST /events
// route-inventory: PATCH /events/:key
// route-inventory: POST /events/:key/publish
// route-inventory: POST /events/:key/cancel
// route-inventory: POST /api/agent-events
// Acceptance (failing-first, Test Author owned): public API preserves event
// freshness across cache hits and mutations (J2). At source pin c84bbef9,
// src/public-data/cache.ts grants a 60s isolate TTL with no mutation fence,
// src/public-data/routes.ts replays a full max-age=60 on cached 200/304 and
// publishes reads without a generation check, and event mutations retire
// HTML/home caches only — so a near-expiry hit extends downstream freshness
// and pre-retirement reads refill after mutation. These tests pin the fix:
// remaining-TTL hits, retire on committed moderator/agent mutations (never on
// refusal/rollback), a generation fence for deferred readers, and preserved
// bounds/ETags/session-free/community/join behavior plus machine-checkable
// docs. Real app + agent-testdb/CI Postgres only for the DB slice; the docs
// slice is offline. Fake clock plus explicit deferred-reader gates, no sleeps.
// The builder implements on this branch and never edits this file; corrections
// return to the Test Author.
import { readFileSync, readdirSync } from "node:fs";
import { URL } from "node:url";
import { serializeSigned } from "hono/utils/cookie";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchAppPath } from "./helpers/fetch-app";
import { events, rsvps } from "../src/db/admin-schema";
import { users } from "../src/db/schema";
import type { Env } from "../src/env";
import { API_PUBLIC_BOUNDS } from "../src/public-data/contracts";
import type { PublicApiEventCollectionDto } from "../src/public-data/contracts";
import {
  API_PUBLIC_CACHE_TTL_MS,
  __resetApiPublicCacheForTests,
  readApiPublicCache,
  writeApiPublicCache,
} from "../src/public-data/cache";
import { getOpenApiDocument } from "../src/public-data/openapi";
import {
  createMemorySessionStore,
  hashToken,
  newSessionToken,
  type SessionStore,
} from "../src/sessions";
import { sha256Hex } from "../src/bot/signer";
import {
  DEFAULT_CONFIG as AGENT_DEFAULT_CONFIG,
  handleAgentEvent,
  type IngressConfig,
} from "../src/agent-events/service";
import { createMemberDataFixture, type MemberDataFixture } from "./helpers/member-data-db";
import { validatePublicSchema } from "./helpers/public-api-schema";

const gates = vi.hoisted(() => ({
  collection: null as null | { used: boolean; arrived: () => void; gate: Promise<void> },
  detail: null as null | { used: boolean; arrived: () => void; gate: Promise<void> },
}));
vi.mock("../src/events/reads", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/events/reads")>();
  return {
    ...original,
    listPublicApiEvents: async (...args: Parameters<typeof original.listPublicApiEvents>) => {
      const result = await original.listPublicApiEvents(...args);
      const gate = gates.collection;
      if (gate && !gate.used) {
        gate.used = true;
        gate.arrived();
        await gate.gate;
      }
      return result;
    },
    getPublicApiEvent: async (...args: Parameters<typeof original.getPublicApiEvent>) => {
      const result = await original.getPublicApiEvent(...args);
      const gate = gates.detail;
      if (gate && !gate.used) {
        gate.used = true;
        gate.arrived();
        await gate.gate;
      }
      return result;
    },
  };
});

// The Discord write-back carrier stays out of this suite (covered by the
// write-back suites): stub the transport edge and keep the store transactions
// real. Without this the routes warn on the missing queue binding.
vi.mock("../src/jobs/worker", () => ({
  enqueueSyncEvent: async () => true,
}));

const APP_URL = "https://next.example.test";
const SESSION_SECRET = "test-session-secret-at-least-32-bytes-long";

const key = (n: number) => String(n).padStart(26, "0");

const maxAgeOf = (res: Response): number | null => {
  const header = res.headers.get("cache-control");
  const match = header ? header.match(/max-age=(\d+)/) : null;
  return match ? Number(match[1]) : null;
};

describe("public API freshness docs (offline)", () => {
  it("documents remaining freshness and the 60s bound in the served OpenAPI description", async () => {
    const spec = getOpenApiDocument(APP_URL);
    const description = String(spec.info.description ?? "");
    expect(description.toLowerCase()).toContain("fresh");
    expect(description).toContain("60");
    expect(description.toLowerCase()).toMatch(/remain|left|original/);
  });

  it("states same-isolate retirement is not a global edge purge, with TTL as the cross-isolate bound", async () => {
    const spec = getOpenApiDocument(APP_URL);
    const specText = String(spec.info.description ?? "").toLowerCase();
    expect(specText).toContain("isolate");
    expect(specText).toMatch(/ttl|60/);
    expect(specText).toMatch(/retire|fresh|remain/);
    expect(specText).toMatch(/not.*(global|edge)|isolate-local|same-isolate/);

    const root = new URL("../", import.meta.url);
    const candidates: string[] = [];
    try {
      for (const entry of readdirSync(new URL("docs/", root), { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith(".md")) {
          candidates.push(readFileSync(new URL(`docs/${entry.name}`, root), "utf8"));
        }
      }
    } catch {}
    const hasPublicFreshnessDoc = candidates.some((text) => {
      const lower = text.toLowerCase();
      const namesPublicApi = text.includes("/api/public") || lower.includes("public api");
      return (
        namesPublicApi &&
        lower.includes("isolate") &&
        /ttl|max-age|60/.test(lower) &&
        /retire|fresh|remain/.test(lower) &&
        /not.*(global|edge)|isolate-local|same-isolate/.test(lower)
      );
    });
    expect(hasPublicFreshnessDoc).toBe(true);
  });
});

describe.skipIf(!process.env.DATABASE_URL)("public API event freshness acceptance", () => {
  let fixture: MemberDataFixture;
  let db: MemberDataFixture["db"];
  let store: SessionStore;
  let env: Env;

  const CALLER = "freshness-agent-under-test";
  const agentCfg: IngressConfig = {
    ...AGENT_DEFAULT_CONFIG,
    enabled: true,
    callerAgentId: CALLER,
    lockWaitMs: 1500,
  };
  const agentToken = `tok-freshness-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  let idemCounter = 0;
  const idemKey = () => `freshness-${Date.now()}-${++idemCounter}`;

  const agentCall = (body: unknown, token: string | null = agentToken) =>
    handleAgentEvent(fixture.client, agentCfg, body, token);

  const AGENT_FIELDS = {
    title: "Agent freshness proof",
    game: "Helldivers 2",
    description: "Uniquely labelled freshness proof.",
    starts_at: "2099-10-01 20:00",
    ends_at: "2099-10-01 22:00",
    timezone: "Europe/London",
    location: "Voice: General",
    capacity: 4,
  };

  beforeAll(async () => {
    fixture = await createMemberDataFixture(process.env.DATABASE_URL!, { max: 5 });
    db = fixture.db;
    store = createMemorySessionStore();
    env = {
      APP_URL,
      SESSION_SECRET,
      DISCORD_CLIENT_ID: "client-id",
      DISCORD_CLIENT_SECRET: "client-secret",
      DISCORD_GUILD_ID: "326474832151838730",
      DISCORD_INVITE_URL: "https://discord.gg/invite",
      DISCORD_BOT_TOKEN: "bot-token",
      SESSION_STORE: store,
      THROTTLE_STORE: async () => null,
      SYNC_EVENT_QUEUE: {},
      get ADMIN_DB() {
        return db;
      },
    } as unknown as Env;
    await fixture.client.unsafe(
      `INSERT INTO agent_event_grants (agent_id, company_id, guild_id, verifier_hash) VALUES ($1,'co',$2,$3)`,
      [CALLER, agentCfg.stagingGuildId, await sha256Hex(agentToken)],
    );
  });

  beforeEach(async () => {
    await fixture.reset();
    __resetApiPublicCacheForTests();
    gates.collection = null;
    gates.detail = null;
  });

  afterAll(async () => {
    await fixture?.dispose();
  });

  const get = async (path: string, init: RequestInit = {}, ip = "192.0.2.81") =>
    fetchAppPath(path, { ...init, headers: { "cf-connecting-ip": ip, ...init.headers } }, env);

  const seed = (n: number, extra: Record<string, unknown> = {}) =>
    db.insert(events).values({
      eventKey: key(n),
      title: `Game ${n}`,
      status: "published",
      startsAt: new Date(Date.UTC(2099, 0, n, 20)),
      endsAt: new Date(Date.UTC(2099, 0, n, 22)),
      ...extra,
    });

  const smuggleTitle = (eventKey: string, title: string) =>
    fixture.client`update events set title = ${title} where event_key = ${eventKey}`;

  const moderatorCookie = async () => {
    const token = newSessionToken();
    await store.create({
      tokenHash: await hashToken(token),
      userId: "100000000000000171",
      username: "100000000000000171",
      avatar: null,
      member: true,
      moderator: true,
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
  };

  const modWrite = async (method: string, path: string, body?: unknown): Promise<Response> =>
    fetchAppPath(
      path,
      {
        method,
        headers: {
          cookie: await moderatorCookie(),
          origin: APP_URL,
          accept: "application/json",
          "content-type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      env,
    );

  const CREATE_FORM = {
    title: "Moderator freshness draft",
    game: "Chess",
    starts_at: "2099-11-04 20:00",
    ends_at: "2099-11-04 22:00",
    timezone: "Europe/London",
    location: "Voice",
    capacity: 8,
  };

  it("serves a collection 200 hit at t0+59s with max-age=1, not a fresh window", async () => {
    await seed(81);
    const t0 = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t0);
    try {
      const first = await get("/api/public/events");
      expect(first.status).toBe(200);
      expect(maxAgeOf(first)).toBe(60);
      const firstBody = await first.text();
      nowSpy.mockReturnValue(t0 + 59_000);
      const hit = await get("/api/public/events");
      expect(hit.status).toBe(200);
      expect(await hit.text()).toBe(firstBody);
      expect(maxAgeOf(hit)).toBe(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("serves a detail 200 hit at t0+59s with max-age=1, not a fresh window", async () => {
    await seed(82);
    const t0 = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t0);
    try {
      const first = await get(`/api/public/events/${key(82)}`);
      expect(first.status).toBe(200);
      expect(maxAgeOf(first)).toBe(60);
      const firstBody = await first.text();
      nowSpy.mockReturnValue(t0 + 59_000);
      const hit = await get(`/api/public/events/${key(82)}`);
      expect(hit.status).toBe(200);
      expect(await hit.text()).toBe(firstBody);
      expect(maxAgeOf(hit)).toBe(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("serves a collection 304 hit at t0+59s with max-age=1", async () => {
    await seed(83);
    const t0 = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t0);
    try {
      const first = await get("/api/public/events");
      const etag = first.headers.get("etag");
      expect(etag).not.toBeNull();
      await first.text();
      nowSpy.mockReturnValue(t0 + 59_000);
      const hit = await get("/api/public/events", {
        headers: { "if-none-match": etag! },
      });
      expect(hit.status).toBe(304);
      expect(hit.headers.get("etag")).toBe(etag);
      expect(maxAgeOf(hit)).toBe(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("serves a detail 304 hit at t0+59s with max-age=1", async () => {
    await seed(84);
    const t0 = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t0);
    try {
      const first = await get(`/api/public/events/${key(84)}`);
      const etag = first.headers.get("etag");
      expect(etag).not.toBeNull();
      await first.text();
      nowSpy.mockReturnValue(t0 + 59_000);
      const hit = await get(`/api/public/events/${key(84)}`, {
        headers: { "if-none-match": etag! },
      });
      expect(hit.status).toBe(304);
      expect(hit.headers.get("etag")).toBe(etag);
      expect(maxAgeOf(hit)).toBe(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("retains max-age=60 on fresh misses after expiry", async () => {
    await seed(85);
    const t0 = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t0);
    try {
      const first = await get("/api/public/events");
      expect(first.status).toBe(200);
      expect(maxAgeOf(first)).toBe(60);
      await first.text();
      nowSpy.mockReturnValue(t0 + API_PUBLIC_CACHE_TTL_MS);
      const miss = await get("/api/public/events");
      expect(miss.status).toBe(200);
      expect(maxAgeOf(miss)).toBe(60);
      const detail = await get(`/api/public/events/${key(85)}`);
      expect(detail.status).toBe(200);
      expect(maxAgeOf(detail)).toBe(60);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("retires collection and detail on a committed moderator PATCH", async () => {
    await seed(91, { title: "Old title", location: "Voice" });
    const before = await get("/api/public/events");
    expect(await before.text()).toContain("Old title");
    const detailBefore = await get(`/api/public/events/${key(91)}`);
    expect(detailBefore.status).toBe(200);

    await smuggleTitle(key(91), "Smuggled title");
    expect(await (await get("/api/public/events")).text()).toContain("Old title");

    const edited = await modWrite("PATCH", `/events/${key(91)}`, { title: "Renamed night" });
    expect(edited.status).toBe(200);

    const after = await get("/api/public/events");
    const html = await after.text();
    expect(html).toContain("Renamed night");
    expect(html).not.toContain("Smuggled title");
    expect(maxAgeOf(after)).toBe(60);
    const detailAfter = await get(`/api/public/events/${key(91)}`);
    expect(detailAfter.status).toBe(200);
    expect(await detailAfter.text()).toContain("Renamed night");
  });

  it("retires the collection on moderator publish so the new event appears", async () => {
    await seed(92, { title: "Debut night", status: "draft", location: "Voice" });
    const before = await get("/api/public/events");
    expect(await before.text()).not.toContain("Debut night");

    const published = await modWrite("POST", `/events/${key(92)}/publish`);
    expect(published.status).toBe(200);

    const after = await get("/api/public/events");
    expect(await after.text()).toContain("Debut night");
    const detail = await get(`/api/public/events/${key(92)}`);
    expect(detail.status).toBe(200);
  });

  it("retires collection and detail on moderator cancel with published-only detail semantics", async () => {
    await seed(93, { title: "Doomed night", location: "Voice" });
    expect(await (await get("/api/public/events")).text()).toContain("Doomed night");
    expect((await get(`/api/public/events/${key(93)}`)).status).toBe(200);

    const cancelled = await modWrite("POST", `/events/${key(93)}/cancel`);
    expect(cancelled.status).toBe(200);

    const after = await get("/api/public/events");
    expect(await after.text()).not.toContain("Doomed night");
    const detail = await get(`/api/public/events/${key(93)}`);
    expect(detail.status).toBe(404);
    expect(await detail.json()).toEqual({
      error: {
        code: "not_found",
        message: "No published event with that key.",
        request_id: expect.any(String),
        next: expect.any(String),
      },
    });
  });

  it("retires the collection on moderator create-as-draft (proven via a smuggled row)", async () => {
    await seed(94, { title: "Old title" });
    expect(await (await get("/api/public/events")).text()).toContain("Old title");
    await smuggleTitle(key(94), "Smuggled title");
    expect(await (await get("/api/public/events")).text()).toContain("Old title");

    const created = await modWrite("POST", "/events", CREATE_FORM);
    expect(created.status).toBe(201);

    const after = await get("/api/public/events");
    const body = await after.text();
    expect(body).toContain("Smuggled title");
    expect(body).not.toContain("Old title");
  });

  it("keeps entries on moderator refusals (unauthenticated, forbidden, not-found, invalid)", async () => {
    await seed(95, { title: "Old title", location: "Voice" });
    expect(await (await get("/api/public/events")).text()).toContain("Old title");
    expect(await (await get(`/api/public/events/${key(95)}`)).text()).toContain("Old title");
    await smuggleTitle(key(95), "Smuggled title");
    expect(await (await get("/api/public/events")).text()).toContain("Old title");
    expect(await (await get(`/api/public/events/${key(95)}`)).text()).toContain("Old title");

    const anon = await fetchAppPath(
      `/events/${key(95)}`,
      {
        method: "PATCH",
        headers: { origin: APP_URL, "content-type": "application/json" },
        body: JSON.stringify({ title: "Hacker" }),
      },
      env,
    );
    expect(anon.status).toBe(401);

    const invalid = await modWrite("PATCH", `/events/${key(95)}`, { title: "" });
    expect(invalid.status).toBe(422);

    const missing = await modWrite("PATCH", `/events/${key(96)}`, { title: "Ghost" });
    expect(missing.status).toBe(404);

    expect(await (await get("/api/public/events")).text()).toContain("Old title");
    const detail = await get(`/api/public/events/${key(95)}`);
    expect(await detail.text()).toContain("Old title");
  });

  it("keeps entries on a rolled-back moderator write (capacity below occupied seats)", async () => {
    const [ev] = await db
      .insert(events)
      .values({
        eventKey: key(97),
        title: "Old title",
        status: "published",
        startsAt: new Date(Date.UTC(2099, 0, 15, 20)),
        endsAt: new Date(Date.UTC(2099, 0, 15, 22)),
        location: "Voice",
        capacity: 2,
      })
      .returning();
    await db
      .insert(users)
      .values([
        { id: "fresh-named-1", username: "fresh-named-1" },
        { id: "fresh-named-2", username: "fresh-named-2" },
      ])
      .onConflictDoNothing();
    await db.insert(rsvps).values([
      { eventId: ev!.id, userId: "fresh-named-1", status: "going" },
      { eventId: ev!.id, userId: "fresh-named-2", status: "going" },
    ]);
    expect(await (await get("/api/public/events")).text()).toContain("Old title");
    await smuggleTitle(key(97), "Smuggled title");
    expect(await (await get("/api/public/events")).text()).toContain("Old title");

    const rolledBack = await modWrite("PATCH", `/events/${key(97)}`, { capacity: 1 });
    expect(rolledBack.status).toBe(422);

    expect(await (await get("/api/public/events")).text()).toContain("Old title");
  });

  it("retires on committed agent publish and update", async () => {
    await seed(98, { title: "Old title" });
    expect(await (await get("/api/public/events")).text()).toContain("Old title");
    await smuggleTitle(key(98), "Smuggled title");
    expect(await (await get("/api/public/events")).text()).toContain("Old title");

    const created = await agentCall({
      op: "create",
      idempotency_key: idemKey(),
      fields: AGENT_FIELDS,
    });
    expect(created.status).toBe(201);
    const eventKey = (created.body as { event_key: string }).event_key;
    expect(typeof eventKey).toBe("string");

    const afterCreate = await get("/api/public/events");
    expect(await afterCreate.text()).toContain("Smuggled title");

    const published = await agentCall({
      op: "publish",
      idempotency_key: idemKey(),
      event_key: eventKey,
    });
    expect(published.status).toBe(200);
    const afterPublish = await get("/api/public/events");
    expect(await afterPublish.text()).toContain("Agent freshness proof");

    const read = await agentCall({
      op: "read",
      idempotency_key: idemKey(),
      event_key: eventKey,
    });
    expect(read.status).toBe(200);
    const version = (read.body as { event: { agent_version: number } }).event.agent_version;
    const updated = await agentCall({
      op: "update",
      idempotency_key: idemKey(),
      event_key: eventKey,
      version,
      fields: { ...AGENT_FIELDS, title: "Agent renamed proof" },
    });
    expect(updated.status).toBe(200);
    const afterUpdate = await get("/api/public/events");
    const body = await afterUpdate.text();
    expect(body).toContain("Agent renamed proof");
    const detail = await get(`/api/public/events/${eventKey}`);
    expect(detail.status).toBe(200);
    expect(await detail.text()).toContain("Agent renamed proof");
  });

  it("retires on agent cancel with published-only detail semantics", async () => {
    const created = await agentCall({
      op: "create",
      idempotency_key: idemKey(),
      fields: { ...AGENT_FIELDS, title: "Agent doomed proof" },
    });
    expect(created.status).toBe(201);
    const eventKey = (created.body as { event_key: string }).event_key;
    const published = await agentCall({
      op: "publish",
      idempotency_key: idemKey(),
      event_key: eventKey,
    });
    expect(published.status).toBe(200);
    expect(await (await get("/api/public/events")).text()).toContain("Agent doomed proof");
    expect((await get(`/api/public/events/${eventKey}`)).status).toBe(200);

    const cancelled = await agentCall({
      op: "cancel",
      idempotency_key: idemKey(),
      event_key: eventKey,
    });
    expect(cancelled.status).toBe(200);

    expect(await (await get("/api/public/events")).text()).not.toContain("Agent doomed proof");
    const detail = await get(`/api/public/events/${eventKey}`);
    expect(detail.status).toBe(404);
  });

  it("keeps entries on agent denials (stale version, validation, quota, wrong caller)", async () => {
    await seed(99, { title: "Old title", location: "Voice" });
    expect(await (await get("/api/public/events")).text()).toContain("Old title");
    await smuggleTitle(key(99), "Smuggled title");
    expect(await (await get("/api/public/events")).text()).toContain("Old title");

    const created = await agentCall({
      op: "create",
      idempotency_key: idemKey(),
      fields: { ...AGENT_FIELDS, title: "Agent denial fixture" },
    });
    expect(created.status).toBe(201);
    const eventKey = (created.body as { event_key: string }).event_key;

    const read = await agentCall({
      op: "read",
      idempotency_key: idemKey(),
      event_key: eventKey,
    });
    expect(read.status).toBe(200);
    const stale = await agentCall({
      op: "update",
      idempotency_key: idemKey(),
      event_key: eventKey,
      version: 999001,
      fields: AGENT_FIELDS,
    });
    expect(stale.status).toBe(409);

    const invalid = await agentCall({
      op: "update",
      idempotency_key: idemKey(),
      event_key: eventKey,
      version: (read.body as { event: { agent_version: number } }).event.agent_version,
      fields: { ...AGENT_FIELDS, title: "" },
    });
    expect(invalid.status).toBe(422);

    const quota = await agentCall({
      op: "create",
      idempotency_key: idemKey(),
      fields: AGENT_FIELDS,
    });
    expect(quota.status).toBe(409);

    const wrongCaller = await agentCall(
      { op: "read", idempotency_key: idemKey(), event_key: eventKey },
      "tok-unknown-freshness",
    );
    expect(wrongCaller.status).toBe(401);

    expect(await (await get("/api/public/events")).text()).toContain("Smuggled title");
  });

  it("documents that event deletion has no moderator or agent path", async () => {
    const store = await import("../src/admin/store");
    expect("deleteEvent" in store).toBe(false);
    const types = await import("../src/agent-events/types");
    expect([...types.OPS]).toEqual(["create", "read", "update", "publish", "cancel"]);
    const res = await modWrite("DELETE", `/events/${key(91)}`);
    expect([404, 405]).toContain(res.status);
  });

  it("never settles a pre-retirement collection read after its deferred completion", async () => {
    await seed(101, { title: "Old title", location: "Voice" });
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let arrived!: () => void;
    const arrivedAtGate = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    gates.collection = { used: false, arrived, gate };
    try {
      const inflight = get("/api/public/events");
      await arrivedAtGate;
      const edited = await modWrite("PATCH", `/events/${key(101)}`, { title: "New title" });
      expect(edited.status).toBe(200);
      releaseGate();
      const overtaken = await inflight;
      expect(overtaken.status).toBe(200);
      expect(await overtaken.text()).toContain("Old title");
      const fresh = await get("/api/public/events");
      const body = await fresh.text();
      expect(body).toContain("New title");
      expect(body).not.toContain("Old title");
    } finally {
      releaseGate();
      gates.collection = null;
    }
  });

  it("never resurrects a cancelled event via a deferred detail read", async () => {
    await seed(102, { title: "Doomed detail", location: "Voice" });
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let arrived!: () => void;
    const arrivedAtGate = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    gates.detail = { used: false, arrived, gate };
    try {
      const inflight = get(`/api/public/events/${key(102)}`);
      await arrivedAtGate;
      const cancelled = await modWrite("POST", `/events/${key(102)}/cancel`);
      expect(cancelled.status).toBe(200);
      releaseGate();
      const overtaken = await inflight;
      expect(overtaken.status).toBe(200);
      expect(await overtaken.text()).toContain("Doomed detail");
      const fresh = await get(`/api/public/events/${key(102)}`);
      expect(fresh.status).toBe(404);
      expect(await (await get("/api/public/events")).text()).not.toContain("Doomed detail");
    } finally {
      releaseGate();
      gates.detail = null;
    }
  });

  it("keeps the 64-entry bound with FIFO eviction", async () => {
    const t0 = 1_000_000;
    for (let n = 0; n < 65; n++) {
      writeApiPublicCache(
        `GET /api/public/events?probe=bound-${n}`,
        {
          status: 200,
          headers: { etag: `"bound-${n}"`, "cache-control": "public, max-age=60" },
          body: `{"probe":${n}}`,
        },
        t0,
      );
    }
    expect(readApiPublicCache("GET /api/public/events?probe=bound-0", t0 + 1)).toBeNull();
    expect(readApiPublicCache("GET /api/public/events?probe=bound-64", t0 + 1)).not.toBeNull();
  });

  it("keeps every collection body within 32 KiB by trimming descriptions", async () => {
    await seed(111, { description: "x".repeat(100_000), title: "Long read" });
    await seed(112, { description: "y".repeat(100_000), title: "Long read two" });
    const res = await get("/api/public/events");
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(new TextEncoder().encode(raw).length).toBeLessThanOrEqual(
      API_PUBLIC_BOUNDS.maxBodyBytes,
    );
    const body = JSON.parse(raw) as PublicApiEventCollectionDto;
    expect(body.data).toHaveLength(2);
    for (const row of body.data) expect(row.description!.endsWith("…")).toBe(true);
    expect(validatePublicSchema(body, "PublicApiEventCollection")).toEqual([]);
  });

  it("keeps ETags stable and session-free representations identical", async () => {
    await seed(113, { title: "Shared night" });
    const anon = await get("/api/public/events");
    const etag = anon.headers.get("etag");
    expect(etag).not.toBeNull();
    const anonBody = await anon.text();
    const mod = await get("/api/public/events", {
      headers: { cookie: await moderatorCookie() },
    });
    expect(await mod.text()).toBe(anonBody);
    const stray = await get("/api/public/events", {
      headers: { cookie: "stray=crumb" },
    });
    expect(await stray.text()).toBe(anonBody);
    const revalidated = await get("/api/public/events", {
      headers: { "if-none-match": etag! },
    });
    expect(revalidated.status).toBe(304);
    expect(revalidated.headers.get("etag")).toBe(etag);
  });

  it("keeps community and join payloads intact with fresh-miss bounds", async () => {
    const community = await get("/api/public/community");
    expect(community.status).toBe(200);
    expect(maxAgeOf(community)).toBe(60);
    expect(validatePublicSchema(await community.json(), "CommunitySnapshot")).toEqual([]);
    const join = await get("/api/public/join");
    expect(join.status).toBe(200);
    expect(maxAgeOf(join)).toBe(60);
    const joinBody = (await (await get("/api/public/join")).json()) as { invite_url: string };
    expect(joinBody.invite_url).toBe("https://discord.gg/invite");

    await seed(114, { title: "Unrelated event", location: "Voice" });
    await get("/api/public/events");
    const edited = await modWrite("PATCH", `/events/${key(114)}`, { title: "Renamed event" });
    expect(edited.status).toBe(200);

    const communityAfter = await get("/api/public/community");
    expect(communityAfter.status).toBe(200);
    expect(validatePublicSchema(await communityAfter.json(), "CommunitySnapshot")).toEqual([]);
    const joinAfter = (await (await get("/api/public/join")).json()) as { invite_url: string };
    expect(joinAfter.invite_url).toBe("https://discord.gg/invite");
  });

  it("keeps conditional GET idempotent and headers machine-checkable", async () => {
    await seed(115);
    const t0 = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t0);
    try {
      const first = await get("/api/public/events");
      expect(first.status).toBe(200);
      const etag = first.headers.get("etag")!;
      expect(etag).toMatch(/^".+"$/);
      expect(maxAgeOf(first)).not.toBeNull();
      await first.text();
      const one = await get("/api/public/events", {
        headers: { "if-none-match": etag },
      });
      const two = await get("/api/public/events", {
        headers: { "if-none-match": etag },
      });
      expect(one.status).toBe(304);
      expect(two.status).toBe(304);
      expect(one.headers.get("etag")).toBe(etag);
      expect(two.headers.get("etag")).toBe(etag);
      expect(one.headers.get("cache-control")).toBe(two.headers.get("cache-control"));
      expect(maxAgeOf(one)).not.toBeNull();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("exposes no privileged data and offers no live invalidation tool", async () => {
    // Control: the fix adds no privileged bytes (no Discord ids, no member
    // data) and no privileged purge endpoint. Unknown invalidation paths
    // stay 404 (an event-key-shaped path keeps its 422 malformed-key refusal,
    // never a purge) and the spec keeps exactly its four public paths.
    await seed(116, { discordEventId: "mirror-fresh-116" });
    const raw = await (await get("/api/public/events")).text();
    expect(raw).not.toContain("mirror-fresh-116");
    const detailRaw = await (await get(`/api/public/events/${key(116)}`)).text();
    expect(detailRaw).not.toContain("mirror-fresh-116");
    for (const path of ["/api/public/cache", "/api/public/invalidate"]) {
      expect((await get(path)).status).toBe(404);
      expect([404, 405]).toContain((await modWrite("POST", path, {})).status);
    }
    expect((await get("/api/public/events/cache")).status).toBe(422);
    const spec = getOpenApiDocument(APP_URL);
    expect(Object.keys(spec.paths).sort()).toEqual(
      [
        "/api/public/community",
        "/api/public/events",
        "/api/public/events/{key}",
        "/api/public/join",
      ].sort(),
    );
  });
});
