// route-inventory: ALL /admin/queue/*
// route-inventory: POST /admin/queue/failed/:id/redispatch
import { Hono } from "hono";
import { serializeSigned } from "hono/utils/cookie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fetchKitQueueRedispatch,
  kitQueueRedispatchFamily,
} from "../src/admin/kit-queue-redispatch";
import { adminApp } from "../src/admin/routes";
import type { RedispatchDeps } from "../src/admin/queue-redispatch";
import type { Env } from "../src/env";
import * as previews from "../src/jobs/preview";
import type { FailedJobReplayCandidate } from "../src/jobs/preview";
import { QA_IDENTITIES, STAGING_APP_URL } from "../src/qa";
import { dispatchHookRequest } from "../src/route-ownership";
import { fetchApp } from "./helpers/fetch-app";
import {
  createMemorySessionStore,
  hashToken,
  newSessionToken,
  type SessionStore,
} from "../src/sessions";

const mocks = vi.hoisted(() => ({ audit: vi.fn(), end: vi.fn(), factory: vi.fn() }));
vi.mock("postgres", () => ({ default: mocks.factory }));
const operator = "100000000000000111";
const secret = "test-session-secret-at-least-32-bytes-long";
const env: Env = {
  APP_URL: STAGING_APP_URL,
  DISCORD_CLIENT_ID: "client-id",
  DISCORD_GUILD_ID: "1545644954272137297",
  DISCORD_INVITE_URL: "https://discord.gg/invite",
  DISCORD_CLIENT_SECRET: "client-secret",
  DISCORD_BOT_TOKEN: "bot-token",
  SESSION_SECRET: secret,
  DATABASE_URL: "postgres://agent_test@agent-testdb:5432/two_web_next",
  QUEUE_RECONCILE_PREVIEW_ENABLED: "true",
  QUEUE_RECONCILE_OPERATOR_ID: operator,
};
const replayPreview = {
  failure: { id: 7, kind: "sync-event", failedAt: "2026-10-07T00:00:00.000Z" },
  observedAt: "2026-10-07T01:00:00.000Z",
  disposition: { action: "replay", reason: "source is still dirty; fresh dispatch" },
} as const;
const replayCandidate: FailedJobReplayCandidate = {
  preview: { ...replayPreview, disposition: { ...replayPreview.disposition } },
  eventKey: "01ARZ3NDEKTSV4RRFFQ69G5FAA",
};
const keepCandidate: FailedJobReplayCandidate = {
  preview: {
    ...replayPreview,
    disposition: {
      action: "keep",
      reason: "definitive refusal; operator recovery required, preserve dead row and snapshot",
    },
  },
  eventKey: "01ARZ3NDEKTSV4RRFFQ69G5FAA",
};

async function cookie(store: SessionStore, userId = operator, moderator = true, expired = false) {
  const token = newSessionToken();
  await store.create({
    tokenHash: await hashToken(token),
    userId,
    username: "fixture",
    avatar: null,
    member: true,
    moderator,
    expiresAt: new Date(Date.now() + (expired ? -60000 : 3600000)),
  });
  return (
    await serializeSigned("__Host-two_session", token, secret, {
      secure: true,
      httpOnly: true,
      sameSite: "Lax",
      path: "/",
    })
  ).split(";")[0]!;
}
// The write envelope's throttle consults this instead of a database: the
// route suite proves guard ordering (untouched before the handler is
// reachable), while the shared throttle suite owns the marker and the
// Postgres suite owns the real bucket.
const throttleStore = vi.fn(async () => null);
// The mocked postgres tag passes interpolated values through, so the receipt
// properties object is one of the recorded call arguments.
function attemptProperties() {
  const found = mocks.audit.mock.calls
    .flat()
    .find((v) => v && typeof v === "object" && !Array.isArray(v) && "outcome" in (v as object));
  return found as unknown as { outcome: { before: null; after: string } };
}
function request(
  store: SessionStore,
  init: RequestInit = {},
  bindings = env,
  path = "/admin/queue/failed/7/redispatch",
  origin = STAGING_APP_URL,
  deps: RedispatchDeps = {
    loadCandidate: async () => replayCandidate,
    dispatch: async () => true,
  },
) {
  const app = new Hono().route("/admin", adminApp(store));
  // Exercise this injected admin router, not the mounted app or a built Kit Worker.
  return fetchApp(
    new Request(`${origin}${path}`, {
      method: "POST",
      ...init,
      headers: { origin: bindings.APP_URL, ...init.headers },
    }),
    { ...bindings, REDISPATCH_DEPS: deps, THROTTLE_STORE: throttleStore } as Env,
    { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext,
    app.fetch,
  );
}

describe("staging one-row guarded re-dispatch admission", () => {
  beforeEach(() => {
    mocks.audit.mockResolvedValue([]);
    mocks.end.mockResolvedValue(undefined);
    mocks.factory.mockImplementation(() =>
      Object.assign(mocks.audit, { json: (x: unknown) => x, end: mocks.end }),
    );
    // A store failure allows (a missed count beats a 500); the seam only
    // records that the envelope consulted the bucket.
    throttleStore.mockImplementation(async () => null);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  it("opts in the exact Kit POST and applies the shared origin refusal before resolving", async () => {
    const path = "/admin/queue/failed/7/redispatch";
    const routeId = "/admin/queue/failed/[id]/redispatch";
    const requestId = "0123456789abcdef";
    const enabled = { ...env, KIT_ROUTE_ADMIN_QUEUE_REDISPATCH: "true" };
    const loadCandidate = vi.fn(async () => replayCandidate);
    const dispatch = vi.fn(async () => true);
    const store = createMemorySessionStore();
    const bindings = {
      ...enabled,
      SESSION_STORE: store,
      THROTTLE_STORE: throttleStore,
      REDISPATCH_DEPS: { loadCandidate, dispatch },
    };
    const bearer = await cookie(store);
    const resolve = vi.fn(async ({ request }: { request: Request }) =>
      fetchKitQueueRedispatch(request, bindings, requestId),
    );

    async function throughHook(
      pathname: string,
      configuration: Env,
      method = "POST",
      origin = configuration.APP_URL,
    ) {
      const url = new URL(pathname, configuration.APP_URL);
      const input = new Request(url, {
        method,
        headers: { accept: "application/json", origin, cookie: bearer, "cf-ray": requestId },
      });
      return dispatchHookRequest(
        { request: input, url, route: { id: routeId }, locals: {} },
        {
          appUrl: configuration.APP_URL,
          apiFamilies: [kitQueueRedispatchFamily(configuration)],
          honoFetch: async () => new Response(null, { status: 204 }),
          resolve,
        },
      );
    }

    for (const [pathname, configuration, method] of [
      [path, env, "POST"],
      [path, { ...enabled, APP_URL: "https://outside.invalid" }, "POST"],
      [path, enabled, "GET"],
      [path.replace("/7/", "/%37/"), enabled, "POST"],
      [path.replace("/7/", "/7.1/"), enabled, "POST"],
      [path.replace("/redispatch", "/preview"), enabled, "POST"],
    ] as const) {
      const fallback = await throughHook(pathname, configuration, method);
      expect(fallback.status).toBe(204);
      expect(fallback.headers.get("x-two-renderer")).toBeNull();
    }
    const crossOrigin = await throughHook(path, enabled, "POST", "https://outside.invalid");
    expect(crossOrigin.status).toBe(403);
    expect(await crossOrigin.json()).toEqual({ error: "cross_origin", request_id: requestId });
    expect(resolve).not.toHaveBeenCalled();
    expect(loadCandidate).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();

    const admitted = await throughHook(path, enabled);
    expect(admitted.status).toBe(200);
    expect(admitted.headers.get("x-two-renderer")).toBe("kit");
    expect(admitted.headers.get("x-request-id")).toBe(requestId);
    expect(await admitted.json()).toEqual({ redispatched: true, ...replayCandidate.preview });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(loadCandidate).toHaveBeenCalledExactlyOnceWith(bindings, 7);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(replayCandidate.eventKey, expect.any(String));
    expect(mocks.audit).toHaveBeenCalledTimes(1);
  });

  it("correlates an unexpected Kit adapter failure without loading or dispatching the row", async () => {
    const store = createMemorySessionStore();
    const loadCandidate = vi.fn();
    const dispatch = vi.fn();
    const requestId = "0123456789abcdef";
    const input = new Request(`${STAGING_APP_URL}/admin/queue/failed/7/redispatch`, {
      method: "POST",
      body: "a locked action body",
      headers: {
        accept: "application/json",
        cookie: await cookie(store),
        origin: STAGING_APP_URL,
      },
    });
    const reader = input.body!.getReader();
    try {
      const bindings = {
        ...env,
        SESSION_STORE: store,
        REDISPATCH_DEPS: { loadCandidate, dispatch },
      };
      const response = await fetchKitQueueRedispatch(input, bindings, requestId);
      expect(response.status).toBe(500);
      expect(await response.text()).toContain(requestId);
      expect(loadCandidate).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
      expect(mocks.audit).not.toHaveBeenCalled();
    } finally {
      reader.releaseLock();
    }
  });

  it("rejects requests outside the literal Kit POST before the moderator or write guards", async () => {
    const store = createMemorySessionStore();
    const bearer = await cookie(store);
    const get = vi.spyOn(store, "get");
    const loadCandidate = vi.fn();
    const bindings = {
      ...env,
      SESSION_STORE: store,
      THROTTLE_STORE: throttleStore,
      REDISPATCH_DEPS: { loadCandidate },
    };
    for (const [method, suffix] of [
      ["GET", "7/redispatch"],
      ["POST", "%37/redispatch"],
      ["POST", "7/extra/redispatch"],
      ["POST", "7/redispatch/"],
    ]) {
      const input = new Request(`${STAGING_APP_URL}/admin/queue/failed/${suffix}`, {
        method,
        headers: { cookie: bearer, origin: STAGING_APP_URL },
      });
      const response = await fetchKitQueueRedispatch(input, bindings, "0123456789abcdef");
      expect(response.status).toBe(404);
    }
    expect(get).not.toHaveBeenCalled();
    expect(throttleStore).not.toHaveBeenCalled();
    expect(loadCandidate).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it.each([undefined, "false", "1", "TRUE", "true "])(
    "flag %s is off before any session/source/audit read",
    async (flag) => {
      const store = createMemorySessionStore();
      const bearer = await cookie(store);
      const get = vi.spyOn(store, "get");
      const loadCandidate = vi.fn();
      const res = await request(
        store,
        { headers: { cookie: bearer } },
        { ...env, QUEUE_RECONCILE_PREVIEW_ENABLED: flag },
        undefined,
        undefined,
        { loadCandidate },
      );
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "redispatch_disabled" });
      expect(get).not.toHaveBeenCalled();
      expect(loadCandidate).not.toHaveBeenCalled();
      expect(throttleStore).not.toHaveBeenCalled();
      expect(mocks.factory).not.toHaveBeenCalled();
    },
  );
  it.each([
    "https://togetherweown.com",
    "https://next.togetherweown.com/",
    "http://localhost:8787",
    "not a URL",
  ])("nonexact staging configuration %s refuses", async (APP_URL) => {
    const loadCandidate = vi.fn();
    const res = await request(
      createMemorySessionStore(),
      {},
      { ...env, APP_URL },
      undefined,
      undefined,
      { loadCandidate },
    );
    expect(res.status).toBe(404);
    expect(loadCandidate).not.toHaveBeenCalled();
  });
  it.each([
    undefined,
    "",
    "invalid",
    "100000000000000111,100000000000000222",
    QA_IDENTITIES["qa-member"]!.discordId,
    QA_IDENTITIES["qa-moderator"]!.discordId,
  ])("operator config %s cannot activate a boundary", async (id) => {
    const loadCandidate = vi.fn();
    const res = await request(
      createMemorySessionStore(),
      {},
      { ...env, QUEUE_RECONCILE_OPERATOR_ID: id },
      undefined,
      undefined,
      { loadCandidate },
    );
    expect(res.status).toBe(404);
    expect(loadCandidate).not.toHaveBeenCalled();
    expect(mocks.factory).not.toHaveBeenCalled();
  });
  it("a staging APP_URL alone does not admit a foreign request origin", async () => {
    const loadCandidate = vi.fn();
    const res = await request(
      createMemorySessionStore(),
      {},
      env,
      undefined,
      "https://elsewhere.example",
      { loadCandidate },
    );
    expect(res.status).toBe(404);
    expect(loadCandidate).not.toHaveBeenCalled();
  });
  it.each(["", "null", "https://elsewhere.example"])(
    "Origin %s refuses before source reads",
    async (origin) => {
      const loadCandidate = vi.fn();
      const res = await request(
        createMemorySessionStore(),
        { headers: { origin } },
        env,
        undefined,
        undefined,
        {
          loadCandidate,
        },
      );
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "cross_origin" });
      expect(loadCandidate).not.toHaveBeenCalled();
    },
  );
  it("an absent Origin cannot borrow Fetch Metadata or a QA token", async () => {
    const app = new Hono().route("/admin", adminApp(createMemorySessionStore()));
    const res = await app.request(
      `${STAGING_APP_URL}/admin/queue/failed/7/redispatch`,
      {
        method: "POST",
        headers: { "sec-fetch-site": "same-origin", "X-TWO-QA-Auth": "fixture" },
      },
      { ...env, REDISPATCH_DEPS: { loadCandidate: vi.fn() } } as Env,
    );
    expect(res.status).toBe(403);
  });
  it.each(["GET", "HEAD", "PUT", "PATCH", "DELETE"])(
    "%s has no redispatch authority",
    async (method) => {
      const store = createMemorySessionStore();
      const get = vi.spyOn(store, "get");
      const loadCandidate = vi.fn();
      const res = await request(store, { method }, env, undefined, undefined, { loadCandidate });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
      expect(get).not.toHaveBeenCalled();
      expect(loadCandidate).not.toHaveBeenCalled();
      expect(mocks.factory).not.toHaveBeenCalled();
    },
  );
  it("a supplied payload is never parsed; dispatch starts from the reconciled source", async () => {
    const parsers = ["json", "text", "formData", "arrayBuffer"] as const;
    const reads = parsers.map((method) => vi.spyOn(Request.prototype, method));
    const store = createMemorySessionStore();
    const dispatch = vi.fn(async () => true);
    const res = await request(
      store,
      {
        body: JSON.stringify({ eventKey: "forged", idempotencyKey: "forged" }),
        headers: { cookie: await cookie(store), "content-type": "application/json" },
      },
      env,
      undefined,
      undefined,
      { loadCandidate: async () => replayCandidate, dispatch },
    );
    expect(res.status).toBe(200);
    for (const read of reads) expect(read).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(replayCandidate.eventKey, expect.any(String));
  });
  it("an oversized supplied payload is refused by size, still never parsed", async () => {
    const parsers = ["json", "text", "formData", "arrayBuffer"] as const;
    const reads = parsers.map((method) => vi.spyOn(Request.prototype, method));
    const store = createMemorySessionStore();
    const dispatch = vi.fn(async () => true);
    const res = await request(
      store,
      {
        body: "x".repeat(1024 * 1024),
        headers: { cookie: await cookie(store), "content-type": "application/json" },
      },
      env,
      undefined,
      undefined,
      { loadCandidate: async () => replayCandidate, dispatch },
    );
    expect(res.status).toBe(413);
    for (const read of reads) expect(read).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("guest and expired sessions bounce through existing OAuth, never dispatch", async () => {
    const store = createMemorySessionStore();
    const dispatch = vi.fn();
    for (const bearer of ["", await cookie(store, operator, true, true)]) {
      const res = await request(store, { headers: { cookie: bearer } }, env, undefined, undefined, {
        loadCandidate: async () => replayCandidate,
        dispatch,
      });
      // A bounced write goes back to the page, never into a re-submit.
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toMatch(/^\/auth\/recover\?next=/);
    }
    expect(dispatch).not.toHaveBeenCalled();
  });
  it("a signed-in non-moderator is forbidden by the panel gate, never dispatched", async () => {
    const store = createMemorySessionStore();
    const dispatch = vi.fn();
    const res = await request(
      store,
      { headers: { cookie: await cookie(store, operator, false) } },
      env,
      undefined,
      undefined,
      { loadCandidate: async () => replayCandidate, dispatch },
    );
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).toContain("You do not have access to this");
    expect(body).toContain('data-testid="error-home"');
    expect(dispatch).not.toHaveBeenCalled();
    expect(mocks.factory).not.toHaveBeenCalled();
  });
  it.each(["100000000000000222", QA_IDENTITIES["qa-moderator"]!.discordId])(
    "moderator %s lacks dedicated authority",
    async (id) => {
      const store = createMemorySessionStore();
      const dispatch = vi.fn();
      const res = await request(
        store,
        { headers: { cookie: await cookie(store, id, true) } },
        env,
        undefined,
        undefined,
        { loadCandidate: async () => replayCandidate, dispatch },
      );
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "operator_required" });
      expect(dispatch).not.toHaveBeenCalled();
      expect(mocks.factory).not.toHaveBeenCalled();
    },
  );
  it("session resolution error refuses without leaking a candidate", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const store = createMemorySessionStore();
    const bearer = await cookie(store);
    vi.spyOn(store, "get").mockRejectedValue(new Error("private session failure"));
    const dispatch = vi.fn();
    const res = await request(store, { headers: { cookie: bearer } }, env, undefined, undefined, {
      loadCandidate: async () => replayCandidate,
      dispatch,
    });
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("private session failure");
    expect(dispatch).not.toHaveBeenCalled();
  });
  it.each(["0", "-1", "01", "1.0", "1e2", "9007199254740992"])(
    "invalid failure selector %s refuses without a source read",
    async (id) => {
      const store = createMemorySessionStore();
      const loadCandidate = vi.fn();
      const res = await request(
        store,
        { headers: { cookie: await cookie(store) } },
        env,
        `/admin/queue/failed/${id}/redispatch`,
        undefined,
        { loadCandidate },
      );
      expect(res.status).toBe(422);
      expect(await res.json()).toEqual({ error: "invalid_failure_id" });
      expect(loadCandidate).not.toHaveBeenCalled();
      expect(mocks.factory).not.toHaveBeenCalled();
    },
  );
  it("query overrides refuse without a source read", async () => {
    const store = createMemorySessionStore();
    const loadCandidate = vi.fn();
    const res = await request(
      store,
      { headers: { cookie: await cookie(store) } },
      env,
      "/admin/queue/failed/7/redispatch?reason=override",
      undefined,
      { loadCandidate },
    );
    expect(res.status).toBe(422);
    expect(loadCandidate).not.toHaveBeenCalled();
  });
  it("unknown ID is a bounded no-store 404, never audited", async () => {
    const store = createMemorySessionStore();
    const dispatch = vi.fn();
    const res = await request(
      store,
      { headers: { cookie: await cookie(store) } },
      env,
      undefined,
      undefined,
      {
        loadCandidate: async () => null,
        dispatch,
      },
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "failure_not_found" });
    expect(dispatch).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });
  it("source error fails closed and does not leak raw diagnostics", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = createMemorySessionStore();
    const dispatch = vi.fn();
    const res = await request(
      store,
      { headers: { cookie: await cookie(store) } },
      env,
      undefined,
      undefined,
      {
        loadCandidate: async () => {
          throw new Error("private SQL failure");
        },
        dispatch,
      },
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "redispatch_unavailable" });
    expect(dispatch).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
    // The null throttle store also warns (fail-open allow); filter to this leg.
    const legWarns = warn.mock.calls.filter(
      ([msg]) => msg === "Queue redispatch candidate load failed.",
    );
    expect(legWarns).toHaveLength(1);
    expect(legWarns[0]).toEqual([
      "Queue redispatch candidate load failed.",
      { exception: "Error", failure_id: 7 },
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private SQL failure");
  });
  it("a keep advice refuses without dispatching or deleting, but audits the refusal", async () => {
    const store = createMemorySessionStore();
    const dispatch = vi.fn();
    const send = vi.fn();
    const res = await request(
      store,
      { headers: { cookie: await cookie(store) } },
      { ...env, SYNC_EVENT_QUEUE: { send } },
      undefined,
      undefined,
      { loadCandidate: async () => keepCandidate, dispatch },
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "redispatch_refused",
      failure: keepCandidate.preview.failure,
      disposition: keepCandidate.preview.disposition,
    });
    expect(dispatch).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    // The refusal carries the preview advice, so it carries a receipt.
    expect(mocks.audit).toHaveBeenCalledTimes(1);
    expect(attemptProperties().outcome).toEqual({ before: null, after: "refused" });
    expect(mocks.end).toHaveBeenCalledExactlyOnceWith({ timeout: 1 });
  });
  it("a missing queue binding fails closed before anything is written", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = createMemorySessionStore();
    const res = await request(
      store,
      { headers: { cookie: await cookie(store) } },
      env,
      undefined,
      undefined,
      { loadCandidate: async () => replayCandidate },
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "redispatch_unavailable" });
    expect(mocks.audit).not.toHaveBeenCalled();
    expect(err).toHaveBeenCalledExactlyOnceWith(
      "queue redispatch prerequisites missing; refusing redispatch.",
      { exception: "MissingConfiguration", failureId: 7 },
    );
    expect(JSON.stringify(err.mock.calls)).not.toContain("redispatch_unavailable");
  });
  it("a dispatch failure fails closed but keeps the attempt receipt", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = createMemorySessionStore();
    const dispatch = vi.fn(async () => {
      throw new Error("private queue failure");
    });
    const res = await request(
      store,
      { headers: { cookie: await cookie(store) } },
      env,
      undefined,
      undefined,
      { loadCandidate: async () => replayCandidate, dispatch },
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "redispatch_unavailable" });
    // The receipt is written before the message is queued, so the 503 keeps
    // the attempt receipt and a retry writes its own.
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(mocks.audit).toHaveBeenCalledTimes(1);
    expect(attemptProperties().outcome).toEqual({ before: null, after: "attempted" });
    expect(mocks.end).toHaveBeenCalledExactlyOnceWith({ timeout: 1 });
    // The null throttle store also warns (fail-open allow); filter to this leg.
    const legWarns = warn.mock.calls.filter(([msg]) => msg === "Queue redispatch dispatch failed.");
    expect(legWarns).toHaveLength(1);
    expect(legWarns[0]).toEqual([
      "Queue redispatch dispatch failed.",
      { exception: "Error", failure_id: 7 },
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private queue failure");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("redispatch_unavailable");
  });
  it("a held lock reports the in-flight dispatch instead of queueing a duplicate", async () => {
    const store = createMemorySessionStore();
    const dispatch = vi.fn(async () => false);
    const res = await request(
      store,
      { headers: { cookie: await cookie(store) } },
      env,
      undefined,
      undefined,
      {
        loadCandidate: async () => replayCandidate,
        dispatch,
      },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      redispatched: true,
      deduped: true,
      ...replayCandidate.preview,
    });
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(replayCandidate.eventKey, expect.any(String));
    // The deduped report reuses this attempt's receipt: advice never answers
    // without a trail written earlier in the same request.
    expect(mocks.audit).toHaveBeenCalledTimes(1);
    expect(mocks.end).toHaveBeenCalledExactlyOnceWith({ timeout: 1 });
  });
  it("a due recovery reuses its immutable request identity", async () => {
    const store = createMemorySessionStore();
    const dispatch = vi.fn(async () => true);
    const candidate: FailedJobReplayCandidate = {
      ...replayCandidate,
      idempotencyKey: "original-request-identity",
    };
    const res = await request(
      store,
      { headers: { cookie: await cookie(store) } },
      env,
      undefined,
      undefined,
      {
        loadCandidate: async () => candidate,
        dispatch,
      },
    );
    expect(res.status).toBe(200);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      replayCandidate.eventKey,
      "original-request-identity",
    );
  });
  it("success dispatches exactly once, audits once, and never reads the preview entrypoint", async () => {
    const store = createMemorySessionStore();
    const previewSpy = vi.spyOn(previews, "previewFailedJob");
    const dispatch = vi.fn(async () => true);
    const send = vi.fn();
    const res = await request(
      store,
      { headers: { cookie: await cookie(store) } },
      { ...env, SYNC_EVENT_QUEUE: { send } },
      undefined,
      undefined,
      { loadCandidate: async () => replayCandidate, dispatch },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ redispatched: true, ...replayCandidate.preview });
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      replayCandidate.eventKey,
      expect.stringMatching(/^[0-9a-f-]{36}$/),
    );
    expect(previewSpy).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(throttleStore).toHaveBeenCalledTimes(1);
    expect(mocks.audit).toHaveBeenCalledTimes(1);
    expect(mocks.audit.mock.calls[0]![0]).toBeInstanceOf(Array);
    expect(attemptProperties().outcome).toEqual({ before: null, after: "attempted" });
    expect(mocks.end).toHaveBeenCalledExactlyOnceWith({ timeout: 1 });
    // The receipt is written before the dispatch is attempted.
    expect(mocks.audit.mock.invocationCallOrder[0]!).toBeLessThan(
      dispatch.mock.invocationCallOrder[0]!,
    );
  });
  it("a dispatch attempt writes exactly one receipt: the trail is append-only", async () => {
    const store = createMemorySessionStore();
    const dispatch = vi.fn(async () => true);
    const res = await request(
      store,
      { headers: { cookie: await cookie(store) } },
      env,
      undefined,
      undefined,
      { loadCandidate: async () => replayCandidate, dispatch },
    );
    expect(res.status).toBe(200);
    expect(dispatch).toHaveBeenCalledTimes(1);
    // One receipt per attempt; the outcome is never stamped afterwards because
    // the audit trail refuses UPDATEs. The response carries the final state.
    expect(mocks.audit).toHaveBeenCalledTimes(1);
    expect(attemptProperties().outcome).toEqual({ before: null, after: "attempted" });
  });
  it("audit failure always refuses the dispatch before anything is queued", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.audit.mockRejectedValue(new Error("private audit failure"));
    const store = createMemorySessionStore();
    const dispatch = vi.fn(async () => true);
    const res = await request(
      store,
      { headers: { cookie: await cookie(store) } },
      env,
      undefined,
      undefined,
      {
        loadCandidate: async () => replayCandidate,
        dispatch,
      },
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "redispatch_unavailable" });
    expect(dispatch).not.toHaveBeenCalled();
    expect(mocks.end).toHaveBeenCalledTimes(1);
    // The null throttle store also warns (fail-open allow); filter to this leg.
    const legWarns = warn.mock.calls.filter(
      ([msg]) => msg === "Queue redispatch audit failed; refusing the dispatch.",
    );
    expect(legWarns).toHaveLength(1);
    expect(legWarns[0]).toEqual([
      "Queue redispatch audit failed; refusing the dispatch.",
      { exception: "Error", failure_id: 7 },
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private audit failure");
  });
});
