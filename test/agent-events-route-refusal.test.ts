// route-inventory: POST /api/agent-events
import { afterEach, describe, expect, it, vi } from "vitest";
import { requestApp } from "./helpers/fetch-app";
import type { Env } from "../src/env";
import { DEFAULT_CONFIG } from "../src/agent-events/service";
import { makeFakeAgentDb } from "./helpers/fake-agent-ingress-db";
import {
  agentCaller as CALLER,
  agentCreate,
  agentCredential as CRED,
} from "./helpers/machine-requests";

const baseEnv = {
  APP_URL: "https://next.example.test",
} as unknown as Env;

const enabledEnv = {
  ...baseEnv,
  AGENT_EVENTS_ENABLED: "true",
  AGENT_EVENTS_CALLER_AGENT_ID: CALLER,
} as unknown as Env;

afterEach(() => vi.unstubAllGlobals());

function noFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("fetch must not be called on the route refusal paths");
    }),
  );
}

const executionCtx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as never;

describe("agent-events route refusal (DB-free kill)", () => {
  it("a disabled ingress answers 404 without touching a store", async () => {
    noFetch();
    const res = await requestApp(
      "/api/agent-events",
      { method: "POST", body: "{}" },
      baseEnv,
      executionCtx,
    );
    expect(res.status).toBe(404);
    expect((await res.json()) as { reason: string }).toMatchObject({
      reason: "ingress_disabled",
    });
  });

  it("an enabled ingress with no store answers 503", async () => {
    noFetch();
    const res = await requestApp(
      "/api/agent-events",
      { method: "POST", body: "{}" },
      enabledEnv,
      executionCtx,
    );
    expect(res.status).toBe(503);
    expect((await res.json()) as { reason: string; message: string }).toMatchObject({
      reason: "ingress_unavailable",
      message: "The agent event store is not configured.",
    });
  });

  it("a valid bearer with an unknown op stays 403, not 401", async () => {
    noFetch();
    const fake = makeFakeAgentDb();
    await fake.addGrant(CRED, {
      id: "grant-route-1",
      agent_id: CALLER,
      guild_id: DEFAULT_CONFIG.stagingGuildId,
      expires_at: null,
      disabled_at: null,
    });
    const env = { ...enabledEnv, AGENT_EVENT_SQL: fake.sql } as unknown as Env;
    const res = await requestApp(
      "/api/agent-events",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${CRED}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ op: "delete", idempotency_key: "route-g3-001" }),
      },
      env,
      executionCtx,
    );
    expect(res.status).toBe(403);
    expect((await res.json()) as { reason: string }).toMatchObject({
      reason: "forbidden_action",
    });
  });

  it("a valid bearer create reaches the service through the injected store", async () => {
    noFetch();
    const fake = makeFakeAgentDb();
    await fake.addGrant(CRED, {
      id: "grant-route-2",
      agent_id: CALLER,
      guild_id: DEFAULT_CONFIG.stagingGuildId,
      expires_at: null,
      disabled_at: null,
    });
    const env = { ...enabledEnv, AGENT_EVENT_SQL: fake.sql } as unknown as Env;
    const res = await requestApp(
      "/api/agent-events",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${CRED}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(agentCreate),
      },
      env,
      executionCtx,
    );
    expect(res.status).toBe(201);
  });
});
