// route-inventory: POST /api/agent-events
// route-inventory: GET /api/public/events/:key
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG, ulid } from "../src/agent-events/service";
import { sha256Hex } from "../src/bot/signer";
import { fetchAppPath } from "./helpers/fetch-app";
import { createMemberDataFixture } from "./helpers/member-data-db";

let fixture;
let afterConflict;
let afterReplay;

afterAll(async () => {
  vi.restoreAllMocks();
  await fixture?.dispose();
});

// Only the missing cached 200 should count as an expected failure.
beforeAll(async () => {
  fixture = await createMemberDataFixture(process.env.DATABASE_URL);
  const sql = fixture.client;
  const token = "test-event-editor";
  const env = {
    APP_URL: "https://next.example.test",
    AGENT_EVENTS_ENABLED: "true",
    AGENT_EVENTS_CALLER_AGENT_ID: "test-agent",
    AGENT_EVENT_SQL: sql,
    THROTTLE_STORE: async () => sql,
    ADMIN_DB: fixture.db,
  };
  await sql`INSERT INTO agent_event_grants (agent_id, company_id, guild_id, verifier_hash)
    VALUES (${env.AGENT_EVENTS_CALLER_AGENT_ID}, 'fixture', ${DEFAULT_CONFIG.stagingGuildId}, ${await sha256Hex(token)})`;
  const otherKey = ulid();
  await sql`INSERT INTO events (event_key, title, status, starts_at, ends_at)
    VALUES (${otherKey}, 'Chess night', 'published', '2099-07-02 18:00Z', '2099-07-02 20:00Z')`;

  async function post(body, status) {
    const response = await fetchAppPath(
      "/api/agent-events",
      {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      env,
    );
    expect(response.status).toBe(status);
    return response.json();
  }

  const fields = {
    title: "Game night",
    starts_at: "2099-07-01 20:00",
    ends_at: "2099-07-01 22:00",
    timezone: "UTC",
    location: "Voice",
  };
  const created = await post({ op: "create", idempotency_key: "create", fields }, 201);
  const update = {
    op: "update",
    idempotency_key: "rename",
    event_key: created.event_key,
    version: created.agent_version,
    fields: { ...fields, title: "Go night" },
  };
  expect(await post(update, 200)).toMatchObject({ agent_version: 2 });

  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  const path = `/api/public/events/${otherKey}`;
  const warm = await fetchAppPath(path, {}, env);
  expect(warm.status).toBe(200);
  const cachedEvent = await warm.json();
  expect(cachedEvent).toMatchObject({ event_key: otherKey, title: "Chess night" });

  async function readDuringOutage() {
    const response = await fetchAppPath(path, {}, { ...env, ADMIN_DB: null });
    if (response.status === 200) {
      expect(await response.json()).toEqual(cachedEvent);
    } else {
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: { code: "unavailable" } });
    }
    return response.status;
  }

  const conflict = await post({ ...update, fields }, 409);
  expect(conflict.reason).toBe("idempotency_conflict");
  afterConflict = await readDuringOutage();

  const replay = await post(update, 200);
  expect(replay).toMatchObject({ replayed: true, event_key: created.event_key, agent_version: 2 });
  afterReplay = await readDuringOutage();
});

it.skipIf(!process.env.DATABASE_URL)(
  "keeps an unrelated event available when the same key is reused with different fields",
  () => {
    expect(afterConflict).toBe(200);
  },
);

it.skipIf(!process.env.DATABASE_URL)(
  "bug c3369a8d: replaying an update keeps an unrelated cached event available during a database outage",
  () => {
    expect(afterReplay).toBe(200);
  },
);
