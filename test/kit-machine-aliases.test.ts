// route-inventory: POST /api/agent-events
// route-inventory: POST /__probe/alert
// route-inventory: POST /csp-reports
// route-inventory: POST /mcp
// route-inventory: OPTIONS /mcp
import { afterEach, expect, it, vi } from "vitest";
import { ALERT_PROBE_HEADER } from "../src/alert-probe-error";
import { sha256Hex } from "../src/bot/signer";
import { withErrorReference } from "../src/http/error-reference";
import hono from "../src/index";
import { QA_HEADER, STAGING_APP_URL } from "../src/qa";
import { agentCaller, agentCreate, agentCredential } from "./helpers/machine-requests";
import { env } from "./helpers/member-data";
import { createMemberDataFixture } from "./helpers/member-data-db";
import site from "./helpers/site-app";

afterEach(() => vi.restoreAllMocks());

const staging = { ...env, APP_URL: STAGING_APP_URL };

it("keeps origin and QA checks before the single alert queue send", async () => {
  const fallback = vi.spyOn(hono, "fetch");
  const send = vi.fn();
  const token = "test-only-probe-token-with-32-plus";
  const probeId = crypto.randomUUID();
  const post = (path: string, origin = STAGING_APP_URL, auth = token) =>
    site.request(
      path,
      {
        method: "POST",
        headers: {
          origin,
          [QA_HEADER]: auth,
          [ALERT_PROBE_HEADER]: probeId,
          accept: "application/json",
        },
      },
      { ...staging, QA_AUTH_TOKEN: token, INTERNAL_ACTION_QUEUE: { send } },
    );
  const path = "/%5f_probe/%61lert";
  expect((await post(path, "https://outside.invalid")).status).toBe(403);
  expect((await post(path, STAGING_APP_URL, "incorrect")).status).toBe(404);
  for (const miss of [
    "/__probe/nope",
    "/__probe/alert/__data.json",
    "/__probe/%2561lert",
    "/__probe%2falert",
    "/__probe/alert%E0%A4%A",
  ]) {
    expect((await post(miss)).status).toBe(404);
  }
  expect(send).not.toHaveBeenCalled();
  const response = await post(path);
  expect(response.status).toBe(500);
  expect(response.headers.has("set-cookie")).toBe(false);
  expect(send).toHaveBeenCalledExactlyOnceWith({
    kind: "alert-probe",
    probeId,
    requestId: response.headers.get("x-request-id"),
  });
  expect(fallback).not.toHaveBeenCalled();
});

it("acknowledges encoded reports from a foreign origin without a session", async () => {
  const fallback = vi.spyOn(hono, "fetch");
  const response = await site.request(
    "/csp%2Dreports",
    { method: "POST", headers: { origin: "https://reporter.invalid" } },
    staging,
  );
  expect(response.status).toBe(204);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.has("set-cookie")).toBe(false);
  expect(response.body).toBeNull();
  expect(fallback).not.toHaveBeenCalled();
});

it.each(["POST", "OPTIONS"])(
  "keeps the original %s pathname for the MCP transport and its rollback",
  async (method) => {
    const fallback = vi.spyOn(hono, "fetch");
    for (const flag of [undefined, "false"]) {
      const bindings = {
        ...staging,
        KIT_ROUTE_MCP: flag,
        KIT_ROUTE_AGENT_EVENTS: flag ? "true" : "false",
      };
      const init = {
        method,
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body:
          method === "POST"
            ? JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 1 })
            : undefined,
      };
      const alias = await site.request("/m%63p", init, bindings);
      expect(alias.status).toBe(404);
      expect(alias.headers.has("set-cookie")).toBe(false);
      expect(alias.headers.get("x-two-renderer")).toBe(flag ? null : "kit");
      expect(fallback).toHaveBeenCalledTimes(flag ? 1 : 0);
      const literal = await site.request("/mcp", init, bindings);
      expect(literal.status).toBe(200);
      if (method === "POST") {
        expect(literal.headers.get("content-type")).toContain("text/event-stream");
        expect(await literal.text()).toContain('"tools"');
      }
      expect(fallback).toHaveBeenCalledTimes(flag ? 2 : 0);
    }
  },
);

it.skipIf(!process.env.DATABASE_URL)(
  "creates one agent draft through Kit and audits an encoded retry through rollback",
  async () => {
    const fixture = await createMemberDataFixture(process.env.DATABASE_URL!);
    const sql = fixture.client;
    const guild = "123456789012345678";
    const fallback = vi.spyOn(hono, "fetch");
    try {
      await sql`INSERT INTO agent_event_grants (agent_id,company_id,guild_id,verifier_hash)
    VALUES (${agentCaller}, 'fixture', ${guild}, ${await sha256Hex(agentCredential)})`;
      const post = async (flag?: string) => {
        const response = await site.request(
          "/%61pi/agent%2Devents",
          {
            method: "POST",
            headers: {
              authorization: "Bearer " + agentCredential,
              "content-type": "application/json",
            },
            body: JSON.stringify(agentCreate),
          },
          {
            ...staging,
            AGENT_EVENTS_ENABLED: "true",
            AGENT_EVENTS_GUILD_ID: guild,
            AGENT_EVENTS_CALLER_AGENT_ID: agentCaller,
            AGENT_EVENT_SQL: sql,
            KIT_ROUTE_AGENT_EVENTS: flag,
            KIT_ROUTE_MCP: flag ? "true" : "false",
          },
        );
        expect(response.status).toBe(201);
        expect(response.headers.get("x-two-renderer")).toBe(flag ? null : "kit");
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(response.headers.has("set-cookie")).toBe(false);
        return (await response.json()) as {
          event_key: string;
          request_id: string;
          proof_marker: string;
        };
      };
      const created = await post();
      expect(created).toMatchObject({ status: "draft", agent_version: 1 });
      expect(fallback).not.toHaveBeenCalled();
      const retry = await post("false");
      expect(fallback).toHaveBeenCalledOnce();
      expect(retry).toMatchObject({
        event_key: created.event_key,
        proof_marker: created.proof_marker,
        replayed: true,
      });
      expect(retry.request_id).not.toBe(created.request_id);
      expect(await sql`SELECT event_key, title FROM events`).toEqual([
        { event_key: created.event_key, title: agentCreate.fields.title },
      ]);
      expect(
        await sql`SELECT result, request_id FROM agent_event_audits WHERE event_key = ${created.event_key} ORDER BY id`,
      ).toEqual([
        { result: "ok", request_id: created.request_id },
        { result: "replayed", request_id: retry.request_id },
      ]);
    } finally {
      await fixture.dispose();
    }
  },
);

it.each([
  ["/%63sp-reports", 204],
  ["/__probe/%61lert", 503],
  ["/__probe/voice-move", 404],
  ["/__probe/voice-move/se%73sion", 404],
] as const)("preserves %s on a trusted host with a different port", async (path, status) => {
  const token = "test-only-probe-token-with-32-plus";
  const bindings = { ...staging, QA_AUTH_TOKEN: token, STAGING_VOICE_MOVE_ENABLED: "true" };
  const init = {
    method: "POST",
    headers: {
      origin: STAGING_APP_URL,
      [QA_HEADER]: token,
      "cf-ray": "0123456789abcdef-IAD",
      accept: "application/json",
    },
  };
  const url = STAGING_APP_URL + ":8443" + path;
  // The hook attaches the support reference to Hono responses too.
  const request = new Request(url, init);
  const previous = await withErrorReference(
    request,
    await hono.request(request, undefined, bindings),
    init.headers["cf-ray"],
  );
  expect(previous.status).toBe(status);
  const fallback = vi.spyOn(hono, "fetch");
  const current = await site.request(url, init, bindings);
  expect(current.status).toBe(status);
  expect(current.headers.get("cache-control")).toBe(previous.headers.get("cache-control"));
  expect(current.headers.has("set-cookie")).toBe(false);
  expect(await current.text()).toEqual(await previous.text());
  expect(fallback).not.toHaveBeenCalled();
});
