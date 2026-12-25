import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { AGENT_EVENTS_PATH, handleAgentEvents } from "../src/agent-events/route";
import { dispatchHookRequest } from "../src/route-ownership";
import type { IngressEffects } from "../src/agent-events/service";
import type { QueueMessage } from "../src/jobs/types";

type TrackedSync = Extract<QueueMessage, { kind: "sync-event" }>;

const KEY = "01ARYZ6S" + "41TSV4RR" + "FFQ69G5FAV";

vi.mock("../src/agent-events/service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agent-events/service")>()),
  admitAgentEvent: async (
    _sql: unknown,
    _cfg: unknown,
    _credential: unknown,
    _ip: unknown,
    effects: IngressEffects = {},
  ) => ({
    handle: async (body: unknown) => {
      const op = (body as { op?: unknown } | null)?.op;
      if (op === "publish") await effects.writeBack?.({ eventKey: KEY, status: "published" });
      if (op === "cancel") await effects.writeBack?.({ eventKey: KEY, status: "cancelled" });
      return { status: 200, body: { ok: true } };
    },
  }),
}));

vi.mock("../src/jobs/worker", () => ({
  enqueueSyncEvent: async (env: Env, message: TrackedSync) => {
    await env.SYNC_EVENT_QUEUE!.send(
      { ...message, jobId: crypto.randomUUID() },
      { delaySeconds: 10 },
    );
    return true;
  },
}));

const RAY = "0123456789abcdef-LHR";
const OTHER_RAY = "fedcba9876543210-LHR";
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

afterEach(() => vi.restoreAllMocks());

async function callIngress(op: string, headers: Record<string, string>) {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const sent: TrackedSync[] = [];
  const env = {
    APP_URL: "https://next.example.test",
    AGENT_EVENTS_ENABLED: "true",
    AGENT_EVENTS_CALLER_AGENT_ID: "agent-under-test",
    AGENT_EVENT_SQL: {},
    SYNC_EVENT_QUEUE: {
      send: async (message: TrackedSync) => void sent.push(message),
    },
  } as unknown as Env;
  const url = new URL(AGENT_EVENTS_PATH, env.APP_URL);
  const request = new Request(url, {
    method: "POST",
    headers: {
      authorization: "Bearer fixture-credential",
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify({ op, idempotency_key: `wb-${op}-001`, event_key: KEY }),
  });
  const response = await dispatchHookRequest(
    { request, url, route: { id: AGENT_EVENTS_PATH } },
    {
      appUrl: env.APP_URL,
      apiFamilies: [
        {
          flag: "true",
          routes: [{ path: AGENT_EVENTS_PATH, method: "POST", enabled: true, reads: "public" }],
        },
      ],
      resolve: ({ request, locals }) =>
        handleAgentEvents(request, env, (locals as { requestId: string }).requestId, vi.fn()),
    },
  );
  return { response, sent };
}

describe("agent-events write-back request correlation (route level, hermetic)", () => {
  it("carries the validated cf-ray ID from a publish into the sync-event envelope", async () => {
    const { response, sent } = await callIngress("publish", { "cf-ray": RAY });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toBe(RAY);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: "sync-event", eventKey: KEY, requestId: RAY });
    expect(sent[0]!.idempotencyKey).not.toBe(RAY);
  });

  it("carries each request's own ID, not a previous request's", async () => {
    const { response, sent } = await callIngress("cancel", { "cf-ray": OTHER_RAY });
    expect(response.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.requestId).toBe(OTHER_RAY);
    expect(sent[0]!.requestId).not.toBe(RAY);
  });

  it("carries the generated ID when no valid cf-ray arrives, ignoring forged client IDs", async () => {
    const { response, sent } = await callIngress("publish", {
      "cf-ray": "not-a-ray-id",
      "x-request-id": "client-forged-id",
    });
    expect(response.status).toBe(200);
    const echoed = response.headers.get("x-request-id")!;
    expect(echoed).toMatch(ULID);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.requestId).toBe(echoed);
    expect(JSON.stringify(sent)).not.toContain("client-forged-id");
    expect(JSON.stringify(sent)).not.toContain("not-a-ray-id");
  });

  it("assigns an ID to a publish without incoming headers", async () => {
    const { response, sent } = await callIngress("publish", {});
    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toMatch(ULID);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      kind: "sync-event",
      eventKey: KEY,
      requestId: response.headers.get("x-request-id"),
    });
  });

  it("enqueues nothing for an op that dispatches no write-back", async () => {
    const { response, sent } = await callIngress("read", { "cf-ray": RAY });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toBe(RAY);
    expect(sent).toHaveLength(0);
  });
});
