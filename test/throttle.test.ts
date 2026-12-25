import { describe, expect, it } from "vitest";
import { siteRouteInventory } from "./helpers/route-inventory";
import { sharedWriteCaps } from "./helpers/write-caps";
import app from "./app";
import type { Env } from "../src/env";
import { QA_HEADER } from "../src/qa";
import { throttleGuard, type EnvWithThrottle } from "../src/throttle";
import { requestContext } from "../src/http/context";

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

const EXEMPT: Record<string, string> = {
  "POST /csp-reports":
    "database-free funnel sink; flood control in the handler (204 during a DB outage)",
  "POST /api/agent-events": "agent ingress; its own HMAC-signed limiter, same 429 envelope (W14)",
  "PUT /events/:key/rsvp": "shared 12/min transactional RSVP budget (W9)",
  "DELETE /events/:key/rsvp": "shared 12/min transactional RSVP budget (W9)",
  "POST /e/:key/rsvp":
    "HTML adapter invokes the same PUT/DELETE handlers and transactional 12/min RSVP bucket (W10)",
  "PATCH /members/:user": "in-handler 30/min profile-write bucket (W7)",
  "POST /members/:user": "in-handler 30/min profile-write bucket (W7)",
  "POST /admin/ops-overrides":
    "control-bearer refusal; action cap first, then 405; no web throttle/session/upstream touch (bot owns its IP bucket)",
  "PUT /admin/ops-overrides":
    "control-bearer refusal; action cap first, then 405; no web throttle/session/upstream touch (bot owns its IP bucket)",
  "PATCH /admin/ops-overrides":
    "control-bearer refusal; action cap first, then 405; no web throttle/session/upstream touch (bot owns its IP bucket)",
  "DELETE /admin/ops-overrides":
    "control-bearer refusal; action cap first, then 405; no web throttle/session/upstream touch (bot owns its IP bucket)",
  "POST /admin/queue/source-evidence/:id":
    "evidence-bearer refusal; action cap first (oversized 413 DB-free), then 405; no throttle, session, or source touch",
  "PUT /admin/queue/source-evidence/:id":
    "evidence-bearer refusal; action cap first (oversized 413 DB-free), then 405; no throttle, session, or source touch",
  "PATCH /admin/queue/source-evidence/:id":
    "evidence-bearer refusal; action cap first (oversized 413 DB-free), then 405; no throttle, session, or source touch",
  "DELETE /admin/queue/source-evidence/:id":
    "evidence-bearer refusal; action cap first (oversized 413 DB-free), then 405; no throttle, session, or source touch",
  "POST /mcp":
    "public MCP; in-handler shared 60/min public-read budget, same 429 envelope as the public API (B2)",
  "POST /__probe/voice-move/session":
    "read-only staging check; exact origin, action body cap and pinned assertions before any session lookup",
};

describe("every mutating route is throttled", () => {
  const keys = new Set(
    siteRouteInventory()
      .filter((r) => MUTATING.has(r.method))
      .map((r) => `${r.method} ${r.path}`),
  );
  it("finds mutating routes at all", () => expect(keys.size).toBeGreaterThan(10));

  it("has no unthrottled mutating route outside the exemption list", () => {
    // Every route listed in sharedWriteCaps runs through the exhausted-bucket test.
    const bare = [...keys].filter((k) => !(k in sharedWriteCaps) && !(k in EXEMPT));
    for (const k of Object.keys(sharedWriteCaps)) expect(keys.has(k), k).toBe(true);
    expect(bare).toEqual([]);
  });

  it("registers throttled pause/reopen actions in both route families", () => {
    for (const prefix of ["/events", "/admin/events"]) {
      for (const action of ["rsvp-pause", "rsvp-reopen"]) {
        expect(`POST ${prefix}/:key/${action}` in sharedWriteCaps).toBe(true);
      }
    }
  });

  it("keeps the exemption list honest (every entry is a real route)", () => {
    for (const k of Object.keys(EXEMPT)) expect(keys.has(k), k).toBe(true);
  });
});

function fakeStore() {
  const hits: { bucket: string; at: number }[] = [];
  const sql = (async (strings: TemplateStringsArray, ...v: unknown[]) => {
    const head = strings.join("?");
    if (head.includes("pg_advisory_xact_lock")) return [];
    if (head.includes("SELECT count(*)")) {
      const rows = hits.filter((h) => h.bucket === v[0] && h.at > Date.now() - 60_000);
      return [{ n: rows.length, wait: 30 }];
    }
    if (head.includes("INSERT INTO web_throttle_hits"))
      hits.push({ bucket: v[0] as string, at: Date.now() });
    return [];
  }) as unknown as never;
  (
    sql as unknown as { begin: (run: (tx: unknown) => Promise<unknown>) => Promise<unknown> }
  ).begin = (run) => run(sql);
  (sql as unknown as { unsafe: (q: string) => Promise<unknown> }).unsafe = async () => [];
  return { sql, hits };
}

describe("throttle guard", () => {
  function probe(max: number, env: Env) {
    return async (accept?: string) => {
      const c = requestContext(
        new Request("https://two.test/x", { method: "POST", headers: accept ? { accept } : {} }),
        { env },
      );
      return (await throttleGuard(c, "t", max)) ?? c.body(null, 204);
    };
  }
  function stored(max: number) {
    const { sql } = fakeStore();
    return probe(max, { THROTTLE_STORE: async () => sql } as unknown as EnvWithThrottle);
  }

  it("allows the budget then refuses with the one JSON 429 envelope", async () => {
    const post = stored(3);
    for (let i = 0; i < 3; i++) expect((await post()).status).toBe(204);
    const res = await post("application/json");
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("30");
    expect(await res.json()).toMatchObject({ reason: "rate_limited", retry_after: 30 });
  });

  it("renders the branded page for browsers", async () => {
    const post = stored(1);
    await post();
    const res = await post("text/html");
    expect(res.status).toBe(429);
    expect(res.headers.get("content-type")).toContain("text/html");
  });

  it("allows when no store is configured", async () => {
    const post = probe(1, {} as Env);
    for (let i = 0; i < 3; i++) expect((await post()).status).toBe(204);
  });
});

describe("budgets on the legacy paths", () => {
  it("pause/reopen share the existing 30/min event-write budget", async () => {
    const { sql } = fakeStore();
    const e = {
      APP_URL: "https://next.example.test",
      THROTTLE_STORE: async () => sql,
    } as unknown as EnvWithThrottle;
    const actions = ["publish", "cancel", "duplicate", "rsvp-pause", "rsvp-reopen"];
    const init = { method: "POST", headers: { origin: e.APP_URL, accept: "application/json" } };
    for (let i = 0; i < 30; i++) {
      expect(
        (await app.request(`/events/abc/${actions[i % actions.length]}`, init, e)).status,
      ).toBe(401);
    }
    const res = await app.request("/events/abc/rsvp-reopen", init, e);
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ reason: "rate_limited", retry_after: 30 });
  });

  it("logout: 30 then 429; qa login: 10 then 429", async () => {
    const { sql } = fakeStore();
    const e = {
      APP_URL: "https://next.togetherweown.com",
      QA_AUTH_TOKEN: "test-only-qa-token-with-32-plus-chars",
      SESSION_SECRET: "test-session-secret-at-least-32-bytes-long",
      THROTTLE_STORE: async () => sql,
    } as unknown as EnvWithThrottle;
    const json = { method: "POST", headers: { origin: e.APP_URL, accept: "application/json" } };
    for (let i = 0; i < 30; i++) expect((await app.request("/logout", json, e)).status).toBe(303);
    expect((await app.request("/logout", json, e)).status).toBe(429);
    const qa = {
      method: "POST",
      headers: {
        origin: e.APP_URL,
        accept: "application/json",
        [QA_HEADER]: "test-only-qa-token-with-32-plus-chars",
      },
    };
    for (let i = 0; i < 10; i++)
      expect((await app.request("/auth/qa/qa-member", qa, e)).status).toBe(204);
    expect((await app.request("/auth/qa/qa-member", qa, e)).status).toBe(429);
    expect((await app.request("/auth/qa/x", json, e)).status).toBe(404);
  });
});
