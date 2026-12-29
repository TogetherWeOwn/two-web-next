import { afterAll, beforeAll, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/agent-events/service";
import { sha256Hex } from "../src/bot/signer";
import { fetchAppPath } from "./helpers/fetch-app";
import { agentCaller, agentCredential } from "./helpers/machine-requests";
import { createMemberDataFixture } from "./helpers/member-data-db";

const key = "01ARYZ6S41TSV4RRFFQ69G5FAV";
const collection = "/api/public/events";
const detail = `${collection}/${key}`;
const hidden = { listed: [], detail: 404, conditional: 404 };
let fixture;
let pending;
let released;

beforeAll(async () => {
  fixture = await createMemberDataFixture(process.env.DATABASE_URL);
  const sql = fixture.client;
  const [grant] = await sql`
    INSERT INTO agent_event_grants (agent_id, company_id, guild_id, verifier_hash)
    VALUES (${agentCaller}, 'fixture', ${DEFAULT_CONFIG.stagingGuildId}, ${await sha256Hex(agentCredential)})
    RETURNING id`;
  await sql`
    INSERT INTO events (event_key, agent_grant_id, proof_marker, status, title, starts_at, ends_at, location)
    VALUES (${key}, ${grant.id}, 'agent-proof-86881844', 'published', 'Chess night',
            '2099-01-01 20:00Z', '2099-01-01 22:00Z', 'Voice')`;

  const url = new URL(process.env.DATABASE_URL);
  url.searchParams.set("search_path", fixture.schemaName);
  const sending = Promise.withResolvers();
  const release = Promise.withResolvers();
  const env = {
    APP_URL: "https://next.example.test",
    DATABASE_URL: url.href,
    AGENT_EVENTS_ENABLED: "true",
    AGENT_EVENTS_CALLER_AGENT_ID: agentCaller,
    SYNC_EVENT_QUEUE: {
      send(message) {
        sending.resolve(message);
        return release.promise;
      },
    },
  };
  const get = (path, headers) => fetchAppPath(path, { headers }, env);
  const first = await get(detail);
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({ event_key: key, status: "published" });
  const etag = first.headers.get("etag");
  expect(etag).toBeTruthy();

  async function publicReads() {
    const list = await get(collection);
    expect(list.status).toBe(200);
    const { data } = await list.json();
    const event = await get(detail);
    const conditional = await get(detail, { "if-none-match": etag });
    expect([200, 404]).toContain(event.status);
    expect([304, 404]).toContain(conditional.status);
    if (event.ok) expect(await event.json()).toMatchObject({ event_key: key, status: "published" });
    for (const response of [event, conditional]) {
      if (response.status === 404) expect((await response.json()).error.code).toBe("not_found");
    }
    return {
      listed: data.map((row) => row.event_key),
      detail: event.status,
      conditional: conditional.status,
    };
  }
  expect(await publicReads()).toEqual({ listed: [key], detail: 200, conditional: 304 });

  const cancel = fetchAppPath(
    "/api/agent-events",
    {
      method: "POST",
      headers: { authorization: `Bearer ${agentCredential}`, "content-type": "application/json" },
      body: JSON.stringify({ op: "cancel", event_key: key, idempotency_key: "cancel-86881844" }),
    },
    env,
  );
  try {
    const message = await Promise.race([sending.promise, cancel]);
    expect(message).toMatchObject({ kind: "sync-event", eventKey: key });
    // A separate connection must see the commit before the public requests start.
    const [row] = await sql`SELECT status FROM events WHERE event_key = ${key}`;
    expect(row.status).toBe("cancelled");
    pending = await publicReads();
  } finally {
    release.resolve();
    const response = await cancel;
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ event_key: key, status: "cancelled" });
  }
  released = await publicReads();
});

afterAll(async () => fixture?.dispose());

it.skipIf(!process.env.DATABASE_URL)(
  "hides the cancelled event and rejects its old ETag after the queue send finishes",
  () => {
    expect(released).toEqual(hidden);
  },
);

it.skipIf(!process.env.DATABASE_URL)(
  "bug 86881844: public reads hide a cancelled event and reject its old ETag while sync is pending",
  () => {
    expect(pending).toEqual(hidden);
  },
);
