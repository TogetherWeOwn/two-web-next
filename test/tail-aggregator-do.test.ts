import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HEALTH_COOLDOWN_MS,
  HEALTH_DOWN_MS,
  HealthTracker,
  SPIKE_MIN_ERRORS,
} from "../tail/worker";
import {
  BASE_ENV,
  JOBS_SCRIPT,
  MAIN_SCRIPT,
  SHA_A,
  T0,
  UP_ENV,
  crashBatch,
  deferred,
  errBatch,
  fetchTrace,
  makeAggregatorNamespace,
  makeDurableAggregator,
  makeTailFixture,
} from "./helpers/tail-harness";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const parsedJsonResponse = (value: unknown) =>
  ({
    ok: true,
    status: 200,
    json: async () => value,
  }) as unknown as Response;

const wellFormedSpike = {
  event: "error.spike",
  script: MAIN_SCRIPT,
  logs: `Workers & Pages > ${MAIN_SCRIPT} > Observability > Logs`,
  window_seconds: 300,
  requests: 5,
  errors: 5,
  crashes: 0,
  error_rate: 1,
  timestamp: new Date(T0).toISOString(),
};

function healthySyntheticOrUp(target: string, upStatus: number, init?: RequestInit) {
  if (init?.method === "POST") return new Response(null, { status: 200 });
  const path = new URL(target).pathname;
  if (path === "/up") {
    return new Response(null, {
      status: upStatus,
      headers: upStatus === 200 ? { "x-two-origin": "two-web-next" } : undefined,
    });
  }
  return path === "/login"
    ? new Response(null, { status: 302, headers: { location: "/auth/discord" } })
    : new Response("<main>ok</main>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
}

describe("AlertAggregator Durable Object persistence, validation, and attempt fencing", () => {
  it("persists counts across DO restarts, validates routes/payloads, and enforces spike attempt fencing across restarts", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const agg = makeDurableAggregator();

    expect((await agg.post("/unknown", {})).status).toBe(404);
    expect((await agg.post("/observe", {}, "GET")).status).toBe(404);
    expect((await agg.post("/spike-result", { script: "bad", delivered: true })).status).toBe(400);
    expect(
      (
        await agg.post("/spike-result", {
          script: MAIN_SCRIPT,
          delivered: true,
          attemptId: "short",
        })
      ).status,
    ).toBe(400);
    expect((await agg.post("/health-result", { delivered: "yes" })).status).toBe(400);
    expect((await agg.post("/health-result", { delivered: true, attemptId: "short" })).status).toBe(
      400,
    );
    expect((await agg.post("/health", { ok: "yes", at: T0 })).status).toBe(400);

    const first = await agg.post("/observe", errBatch(T0, 3, SHA_A));
    expect(await first.json()).toBeNull();

    agg.restart();
    const second = await agg.post("/observe", errBatch(T0 + 30_000, 2, SHA_A));
    const payload = (await second.json()) as { event: string; attemptId: string };
    expect(payload).toMatchObject({ event: "error.spike", build_sha: SHA_A });
    expect(payload.attemptId).toBeTruthy();

    agg.restart();
    await agg.post("/spike-result", {
      script: MAIN_SCRIPT,
      delivered: true,
      attemptId: "wrong-attempt-id-0000",
    });
    expect(await (await agg.post("/observe", errBatch(T0 + 60_000, 5, SHA_A))).json()).toBeNull();

    await agg.post("/spike-result", {
      script: MAIN_SCRIPT,
      delivered: false,
      attemptId: payload.attemptId,
    });
    const retry = (await (await agg.post("/observe", errBatch(T0 + 60_000, 5, SHA_A))).json()) as {
      event: string;
      attemptId: string;
    };
    expect(retry.event).toBe("error.spike");
    expect(retry.attemptId).not.toBe(payload.attemptId);

    agg.restart();
    await agg.post("/spike-result", {
      script: MAIN_SCRIPT,
      delivered: false,
      attemptId: payload.attemptId,
    });
    expect(await (await agg.post("/observe", errBatch(T0 + 60_000, 1))).json()).toBeNull();
    await agg.post("/spike-result", {
      script: MAIN_SCRIPT,
      delivered: true,
      attemptId: payload.attemptId,
    });
    await agg.post("/spike-result", {
      script: MAIN_SCRIPT,
      delivered: false,
      attemptId: retry.attemptId,
    });
    vi.setSystemTime(T0 + 90_000);
    const afterStaleIgnored = await (
      await agg.post("/observe", errBatch(T0 + 90_000, 5, SHA_A))
    ).json();
    expect(afterStaleIgnored).toMatchObject({ event: "error.spike" });

    expect(
      (await agg.post("/spike-result", { script: MAIN_SCRIPT, delivered: true, attemptId: null }))
        .status,
    ).toBe(200);
    vi.setSystemTime(T0 + 120_000);
    expect(await (await agg.post("/observe", errBatch(T0 + 120_000, 5, SHA_A))).json()).toBeNull();
  });

  it("keeps a legacy health attempt pending until it expires", async () => {
    const pendingAt = T0 + HEALTH_DOWN_MS + 1;
    const agg = makeDurableAggregator({ health: { downSince: T0, pendingAt } });
    const red = async (at: number) => (await agg.post("/health", { ok: false, at })).json();
    expect(await red(pendingAt + 1)).toBeNull();
    expect(await red(pendingAt + HEALTH_COOLDOWN_MS)).toMatchObject({
      downMs: HEALTH_DOWN_MS + 1 + HEALTH_COOLDOWN_MS,
    });
  });

  it("retries a failed health read without overwriting the running outage", async () => {
    const agg = makeDurableAggregator({ health: { downSince: T0 } });
    agg.storage.get
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("health read"));
    const red = { ok: false, at: T0 + HEALTH_DOWN_MS + 1 };
    await expect(agg.post("/health", red)).rejects.toThrow("health read");
    expect(agg.storage.put).not.toHaveBeenCalled();
    expect(await (await agg.post("/health", red)).json()).toMatchObject({
      downMs: HEALTH_DOWN_MS + 1,
    });
  });

  it("single-flights storage load, recovers from load/put failures, fences health restarts, and skips no-op health puts", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const agg = makeDurableAggregator();
    agg.storage.get.mockRejectedValueOnce(new Error("transient load failure"));
    await expect(agg.post("/observe", errBatch(T0, 1, SHA_A))).rejects.toThrow(
      "transient load failure",
    );

    agg.storage.get.mockClear();
    const [r1, r2] = await Promise.all([
      agg.post("/observe", errBatch(T0, 3, SHA_A)),
      agg.post("/observe", errBatch(T0, 2, SHA_A)),
    ]);
    expect(agg.storage.get).toHaveBeenCalledTimes(2);
    const results = [await r1.json(), await r2.json()].filter(Boolean);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ event: "error.spike" });

    await agg.post("/observe", errBatch(T0, 1, SHA_A, JOBS_SCRIPT));
    expect(agg.storage.get).toHaveBeenCalledTimes(2);

    agg.storage.put.mockRejectedValueOnce(new Error("put failed"));
    await expect(agg.post("/observe", errBatch(T0, 4, SHA_A, JOBS_SCRIPT))).rejects.toThrow(
      "put failed",
    );
    const afterRollback = await agg.post("/observe", errBatch(T0, 4, SHA_A, JOBS_SCRIPT));
    expect(await afterRollback.json()).toMatchObject({ script: JOBS_SCRIPT, errors: 5 });

    const spikeRollbackAgg = makeDurableAggregator();
    expect(
      await (await spikeRollbackAgg.post("/observe", crashBatch(T0 - 360_000, 4, SHA_A))).json(),
    ).toBeNull();
    spikeRollbackAgg.storage.put.mockRejectedValueOnce(new Error("spike window put failed"));
    await expect(spikeRollbackAgg.post("/observe", crashBatch(T0, 1, SHA_A))).rejects.toThrow(
      "spike window put failed",
    );
    expect(
      await (await spikeRollbackAgg.post("/observe", crashBatch(T0 - 420_000, 1, SHA_A))).json(),
    ).toMatchObject({ event: "error.spike", crashes: 5 });

    const healthRollbackAgg = makeDurableAggregator();
    expect(
      await (await healthRollbackAgg.post("/health", { ok: false, at: T0 })).json(),
    ).toBeNull();
    healthRollbackAgg.storage.put.mockRejectedValueOnce(new Error("health rollback put failed"));
    await expect(
      healthRollbackAgg.post("/health", { ok: false, at: T0 + HEALTH_DOWN_MS + 1_000 }),
    ).rejects.toThrow("health rollback put failed");
    expect(
      await (await healthRollbackAgg.post("/health", { ok: true, at: T0 + 100_000 })).json(),
    ).toBeNull();
    expect(
      await (await healthRollbackAgg.post("/health", { ok: false, at: T0 + 160_000 })).json(),
    ).toBeNull();

    await agg.post("/health", { ok: false, at: T0 });
    agg.storage.put.mockRejectedValueOnce(new Error("health put failed"));
    await expect(
      agg.post("/health", { ok: false, at: T0 + HEALTH_DOWN_MS + 1_000 }),
    ).rejects.toThrow("health put failed");
    const hRes = (await (
      await agg.post("/health", { ok: false, at: T0 + HEALTH_DOWN_MS + 1_000 })
    ).json()) as { downMs: number; attemptId: string };
    expect(hRes.downMs).toBe(HEALTH_DOWN_MS + 1_000);

    agg.restart();
    const putsBeforeNoop = agg.storage.put.mock.calls.length;
    const staleHealth = await agg.post("/health", { ok: true, at: T0 + 60_000 });
    expect(staleHealth.status).toBe(200);
    expect(await staleHealth.json()).toBeNull();
    expect(agg.storage.put.mock.calls.length).toBe(putsBeforeNoop);

    agg.restart();
    await agg.post("/health-result", { delivered: true, attemptId: "stale-attempt-id-9999" });
    expect(
      await (await agg.post("/health", { ok: false, at: T0 + HEALTH_DOWN_MS + 30_000 })).json(),
    ).toBeNull();
    await agg.post("/health-result", { delivered: false, attemptId: hRes.attemptId });
    const hRetry = (await (
      await agg.post("/health", { ok: false, at: T0 + HEALTH_DOWN_MS + 61_000 })
    ).json()) as { downMs: number; attemptId: string };
    expect(hRetry.downMs).toBe(HEALTH_DOWN_MS + 61_000);
    expect(hRetry.attemptId).not.toBe(hRes.attemptId);
    agg.restart();
    await agg.post("/health-result", { delivered: false, attemptId: hRes.attemptId });
    expect(
      await (await agg.post("/health", { ok: false, at: T0 + HEALTH_DOWN_MS + 62_000 })).json(),
    ).toBeNull();
    const settledNull = await agg.post("/health-result", { delivered: true, attemptId: null });
    expect(settledNull.status).toBe(200);
    expect(await settledNull.json()).toBeNull();
  });

  it("retries failed acknowledgements once, never duplicates ok settlement, and supports local-fallback settlement", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const agg = makeDurableAggregator();
    const ackMethods: string[] = [];
    let spikeResultCalls = 0;
    let healthResultCalls = 0;
    const flakyNs = makeAggregatorNamespace(async (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/spike-result") {
        ackMethods.push(req.method);
        if (++spikeResultCalls === 1) return new Response(null, { status: 500 });
      }
      if (path === "/health-result") {
        ackMethods.push(req.method);
        if (++healthResultCalls === 1) return new Response(null, { status: 500 });
      }
      return agg.current.fetch(req);
    });

    const fx = makeTailFixture({
      nowStart: T0,
      fetch: vi.fn(
        async (_url: string, init?: RequestInit) =>
          new Response(null, { status: init?.method === "POST" ? 500 : 503 }),
      ) as unknown as typeof fetch,
    });
    const env = { ...UP_ENV, ALERT_AGGREGATOR: flakyNs };

    await fx.worker.tail(
      Array.from({ length: 5 }, () => fetchTrace(500, T0)),
      env,
    );
    expect(spikeResultCalls).toBe(2);
    expect(ackMethods).toEqual(["POST", "POST"]);

    await fx.worker.scheduled(fx.event, env);
    fx.advance(HEALTH_DOWN_MS + 1_000);
    await fx.worker.scheduled(fx.event, env);
    expect(healthResultCalls).toBe(2);

    let okSpikeAcks = 0;
    let okHealthAcks = 0;
    const okAgg = makeDurableAggregator();
    const okNs = makeAggregatorNamespace(async (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/spike-result") okSpikeAcks += 1;
      if (path === "/health-result") okHealthAcks += 1;
      return okAgg.current.fetch(req);
    });
    const okFx = makeTailFixture({
      nowStart: T0,
      fetch: vi.fn(async (target: string, init?: RequestInit) =>
        healthySyntheticOrUp(target, 503, init),
      ) as unknown as typeof fetch,
    });
    const okEnv = { ...UP_ENV, ALERT_AGGREGATOR: okNs };
    await okFx.worker.tail(
      Array.from({ length: 5 }, () => fetchTrace(500, T0)),
      okEnv,
    );
    expect(okSpikeAcks).toBe(1);
    await okFx.worker.scheduled(okFx.event, okEnv);
    okFx.advance(HEALTH_DOWN_MS + 1_000);
    await okFx.worker.scheduled(okFx.event, okEnv);
    expect(okHealthAcks).toBe(1);
  });

  it("preserves attemptId and delivered=false across retried acknowledgements and DO restarts", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const spikeAgg = makeDurableAggregator();
    let spikeResultCalls = 0;
    const retryStarted = deferred<void>();
    const releaseRetry = deferred<void>();
    const spikeNs = makeAggregatorNamespace(async (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/spike-result") {
        spikeResultCalls += 1;
        if (spikeResultCalls === 1) {
          await spikeAgg.current.fetch(req);
          return new Response(null, { status: 500 });
        }
        if (spikeResultCalls === 2) {
          retryStarted.resolve();
          await releaseRetry.promise;
        }
      }
      return spikeAgg.current.fetch(req);
    });

    const webhookBStarted = deferred<void>();
    const releaseWebhookB = deferred<void>();
    let webhookCalls = 0;
    const spikeFx = makeTailFixture({
      nowStart: T0,
      fetch: vi.fn(async () => {
        webhookCalls += 1;
        if (webhookCalls === 1) return new Response(null, { status: 500 });
        if (webhookCalls === 2) {
          webhookBStarted.resolve();
          await releaseWebhookB.promise;
        }
        return new Response(null, { status: 200 });
      }) as unknown as typeof fetch,
    });
    const spikeEnv = { ...BASE_ENV, ALERT_AGGREGATOR: spikeNs };

    const workA = spikeFx.worker.tail(
      Array.from({ length: 5 }, () => fetchTrace(500, T0)),
      spikeEnv,
    );
    await retryStarted.promise;

    const workB = spikeFx.worker.tail(
      Array.from({ length: 5 }, () => fetchTrace(500, T0)),
      spikeEnv,
    );
    await webhookBStarted.promise;

    spikeAgg.restart();
    releaseRetry.resolve();
    await workA;

    await spikeFx.worker.tail(
      Array.from({ length: 5 }, () => fetchTrace(500, T0)),
      spikeEnv,
    );
    expect(webhookCalls).toBe(2);

    releaseWebhookB.resolve();
    await workB;
    expect(webhookCalls).toBe(2);

    const healthAgg = makeDurableAggregator();
    let healthResultCalls = 0;
    const healthNs = makeAggregatorNamespace(async (req) => {
      if (new URL(req.url).pathname === "/health-result" && ++healthResultCalls === 1) {
        return new Response(null, { status: 500 });
      }
      return healthAgg.current.fetch(req);
    });
    let healthWebhookCalls = 0;
    const healthFx = makeTailFixture({
      nowStart: T0,
      fetch: vi.fn(async (target: string, init?: RequestInit) => {
        if (init?.method === "POST") {
          healthWebhookCalls += 1;
          return new Response(null, { status: healthWebhookCalls === 1 ? 500 : 200 });
        }
        return healthySyntheticOrUp(target, 503, init);
      }) as unknown as typeof fetch,
    });
    const healthEnv = { ...UP_ENV, ALERT_AGGREGATOR: healthNs };
    await healthFx.worker.scheduled(healthFx.event, healthEnv);
    healthFx.advance(HEALTH_DOWN_MS + 1_000);
    await healthFx.worker.scheduled(healthFx.event, healthEnv);
    healthFx.advance(60_000);
    await healthFx.worker.scheduled(healthFx.event, healthEnv);
    expect(healthResultCalls).toBe(3);
    expect(healthWebhookCalls).toBe(2);
  });

  it("clears local and applied-but-unacknowledged DO pending state on failed delivery so retries page", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);

    let localPosts = 0;
    const localOnlyFx = makeTailFixture({
      nowStart: T0,
      fetch: vi.fn(async (target: string, init?: RequestInit) => {
        if (init?.method !== "POST") return healthySyntheticOrUp(target, 503, init);
        return new Response(null, { status: ++localPosts === 1 ? 500 : 200 });
      }) as unknown as typeof fetch,
    });
    await localOnlyFx.worker.scheduled(localOnlyFx.event, UP_ENV);
    localOnlyFx.advance(HEALTH_DOWN_MS + 1_000);
    await localOnlyFx.worker.scheduled(localOnlyFx.event, UP_ENV);
    localOnlyFx.advance(60_000);
    await localOnlyFx.worker.scheduled(localOnlyFx.event, UP_ENV);
    expect(localOnlyFx.receipts().filter((r) => r.event === "uptime.down")).toMatchObject([
      { delivery: "ops.alert.delivery_failed" },
      { delivery: "ops.alert.delivered" },
    ]);

    const flappyNs = makeAggregatorNamespace(async (req) => {
      const path = new URL(req.url).pathname;
      return path === "/observe" || path === "/health"
        ? new Response(null, { status: 503 })
        : new Response("{}", { status: 200 });
    });
    let flappySpikePosts = 0;
    const flappySpikeFx = makeTailFixture({
      nowStart: T0,
      fetch: vi.fn(
        async () => new Response(null, { status: ++flappySpikePosts === 1 ? 500 : 200 }),
      ) as unknown as typeof fetch,
    });
    await flappySpikeFx.worker.tail(
      Array.from({ length: 5 }, () => fetchTrace(500, T0)),
      { ...BASE_ENV, ALERT_AGGREGATOR: flappyNs },
    );
    flappySpikeFx.advance(60_000);
    await flappySpikeFx.worker.tail(
      Array.from({ length: 5 }, () => fetchTrace(500, flappySpikeFx.now())),
      { ...BASE_ENV, ALERT_AGGREGATOR: flappyNs },
    );
    expect(flappySpikeFx.receipts()).toMatchObject([
      { event: "error.spike", delivery: "ops.alert.delivery_failed" },
      { event: "error.spike", delivery: "ops.alert.delivered" },
    ]);

    let flappyHealthPosts = 0;
    const flappyHealthFx = makeTailFixture({
      nowStart: T0,
      fetch: vi.fn(async (target: string, init?: RequestInit) => {
        if (init?.method !== "POST") return healthySyntheticOrUp(target, 503, init);
        return new Response(null, { status: ++flappyHealthPosts === 1 ? 500 : 200 });
      }) as unknown as typeof fetch,
    });
    const flappyHealthEnv = { ...UP_ENV, ALERT_AGGREGATOR: flappyNs };
    await flappyHealthFx.worker.scheduled(flappyHealthFx.event, flappyHealthEnv);
    flappyHealthFx.advance(HEALTH_DOWN_MS + 1_000);
    await flappyHealthFx.worker.scheduled(flappyHealthFx.event, flappyHealthEnv);
    flappyHealthFx.advance(60_000);
    await flappyHealthFx.worker.scheduled(flappyHealthFx.event, flappyHealthEnv);
    expect(flappyHealthFx.receipts().filter((r) => r.event === "uptime.down")).toMatchObject([
      { delivery: "ops.alert.delivery_failed" },
      { delivery: "ops.alert.delivered" },
    ]);

    const lostAgg = makeDurableAggregator();
    let observeCalls = 0;
    let healthCalls = 0;
    const lostNs = makeAggregatorNamespace(async (req) => {
      const path = new URL(req.url).pathname;
      const applied = await lostAgg.current.fetch(req);
      if (path === "/observe" && ++observeCalls === 1) return new Response(null, { status: 503 });
      if (path === "/health" && ++healthCalls <= 2) return new Response(null, { status: 503 });
      return applied;
    });
    let lostSpikePosts = 0;
    const lostSpikeFx = makeTailFixture({
      nowStart: T0,
      fetch: vi.fn(
        async () => new Response(null, { status: ++lostSpikePosts === 1 ? 500 : 200 }),
      ) as unknown as typeof fetch,
    });
    await lostSpikeFx.worker.tail(
      Array.from({ length: 5 }, () => fetchTrace(500, T0)),
      { ...BASE_ENV, ALERT_AGGREGATOR: lostNs },
    );
    lostSpikeFx.advance(60_000);
    await lostSpikeFx.worker.tail(
      Array.from({ length: 5 }, () => fetchTrace(500, lostSpikeFx.now())),
      { ...BASE_ENV, ALERT_AGGREGATOR: lostNs },
    );
    expect(lostSpikeFx.receipts()).toMatchObject([
      { event: "error.spike", delivery: "ops.alert.delivery_failed" },
      { event: "error.spike", delivery: "ops.alert.delivered" },
    ]);

    let lostHealthPosts = 0;
    const lostHealthFx = makeTailFixture({
      nowStart: T0,
      fetch: vi.fn(async (target: string, init?: RequestInit) => {
        if (init?.method !== "POST") return healthySyntheticOrUp(target, 503, init);
        return new Response(null, { status: ++lostHealthPosts === 1 ? 500 : 200 });
      }) as unknown as typeof fetch,
    });
    const lostHealthEnv = { ...UP_ENV, ALERT_AGGREGATOR: lostNs };
    await lostHealthFx.worker.scheduled(lostHealthFx.event, lostHealthEnv);
    lostHealthFx.advance(HEALTH_DOWN_MS + 1_000);
    await lostHealthFx.worker.scheduled(lostHealthFx.event, lostHealthEnv);
    lostHealthFx.advance(60_000);
    await lostHealthFx.worker.scheduled(lostHealthFx.event, lostHealthEnv);
    expect(lostHealthFx.receipts().filter((r) => r.event === "uptime.down")).toMatchObject([
      { delivery: "ops.alert.delivery_failed" },
      { delivery: "ops.alert.delivered" },
    ]);
  });
});

describe("aggregator authoritative verdicts, stall deadline, and malformed payload fallback", () => {
  it("keeps DO /observe and /health verdicts authoritative without falling back locally", async () => {
    const warnings: string[] = [];
    vi.spyOn(console, "warn").mockImplementation((line: unknown) => {
      warnings.push(String(line));
    });
    const paths: string[] = [];
    const healthBodies: Record<string, unknown>[] = [];
    const settledBodies: Record<string, unknown>[] = [];
    let mode: "null" | "verdict" = "null";
    const ns = makeAggregatorNamespace(async (req) => {
      const path = new URL(req.url).pathname;
      paths.push(path);
      const body = (await req.json()) as Record<string, unknown>;
      if (path === "/health") healthBodies.push(body);
      if (path === "/spike-result" || path === "/health-result") {
        settledBodies.push(body);
        return Response.json(null);
      }
      if (mode === "null") return Response.json(null);
      if (path === "/observe") return Response.json(wellFormedSpike);
      return Response.json({ downMs: 121_000, attemptId: "health-attempt-1" });
    });

    const fx = makeTailFixture({
      nowStart: T0 + 60_000,
      fetch: vi.fn(async (target: string, init?: RequestInit) =>
        healthySyntheticOrUp(target, 503, init),
      ) as unknown as typeof fetch,
    });
    const env = { ...UP_ENV, ALERT_AGGREGATOR: ns };

    await fx.worker.tail(
      Array.from({ length: 5 }, () => fetchTrace(500, fx.now())),
      env,
    );
    expect(paths).toEqual(["/observe"]);
    expect(fx.tracker.snapshot()).toEqual({});
    expect(fx.contents()).toEqual([]);

    await fx.worker.scheduled(fx.event, env);
    fx.advance(HEALTH_DOWN_MS + 1_000);
    await fx.worker.scheduled(fx.event, env);
    expect(paths).toEqual(["/observe", "/health", "/health"]);
    expect(healthBodies).toEqual([
      { ok: false, at: T0 + 60_000 },
      { ok: false, at: T0 + 60_000 + HEALTH_DOWN_MS + 1_000 },
    ]);
    expect(fx.health.snapshot().downSince).toBeNull();
    expect(fx.contents()).toEqual([]);
    expect(warnings).toEqual([]);

    paths.length = 0;
    mode = "verdict";
    await fx.worker.tail([fetchTrace(500, fx.now())], env);
    expect(paths).toEqual(["/observe", "/spike-result"]);
    expect(fx.contents()[0]).toEqual(wellFormedSpike);
    expect(fx.tracker.snapshot()).toEqual({});

    paths.length = 0;
    await fx.worker.scheduled(fx.event, env);
    expect(paths).toEqual(["/health", "/health-result"]);
    expect(fx.contents()[1]).toMatchObject({ event: "uptime.down", down_seconds: 121 });
    expect(settledBodies.at(-1)).toEqual({ delivered: true, attemptId: "health-attempt-1" });
    expect(fx.health.snapshot().downSince).toBeNull();
    expect(warnings).toEqual([]);

    const longOutageNs = makeAggregatorNamespace(async (req) => {
      if (new URL(req.url).pathname === "/health") {
        return Response.json({ downMs: 86_400_000, attemptId: "health-long-outage-1" });
      }
      return Response.json(null);
    });
    const longOutageFx = makeTailFixture({
      nowStart: T0,
      fetch: vi.fn(async (target: string, init?: RequestInit) =>
        healthySyntheticOrUp(target, 503, init),
      ) as unknown as typeof fetch,
    });
    await longOutageFx.worker.scheduled(longOutageFx.event, {
      ...UP_ENV,
      ALERT_AGGREGATOR: longOutageNs,
    });
    expect(longOutageFx.contents()).toEqual([
      expect.objectContaining({ event: "uptime.down", down_seconds: 86_400 }),
    ]);
  });

  it("clears aggregator deadline timers on fast replies", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const agg = makeDurableAggregator();
    const fx = makeTailFixture({
      nowStart: T0,
      fetch: vi.fn(async (target: string, init?: RequestInit) =>
        healthySyntheticOrUp(target, 200, init),
      ) as unknown as typeof fetch,
    });
    const env = { ...UP_ENV, ALERT_AGGREGATOR: agg.namespace };
    const before = vi.getTimerCount();
    await fx.worker.tail(
      Array.from({ length: 5 }, () => fetchTrace(500, T0)),
      env,
    );
    await fx.worker.scheduled(fx.event, env);
    expect(vi.getTimerCount()).toBe(before);
  });

  it("enforces the exact 5000ms aggregator deadline across stalled headers and stalled json()", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const pendingObserve = deferred<Response>();
    const pendingHealth = deferred<Response>();
    let ackCalls = 0;
    const stalledNs = makeAggregatorNamespace((req) => {
      const path = new URL(req.url).pathname;
      if (path === "/observe") return pendingObserve.promise;
      if (path === "/health") return pendingHealth.promise;
      ackCalls += 1;
      return deferred<Response>().promise;
    });

    const fx = makeTailFixture({
      nowStart: T0,
      fetch: vi.fn(
        async (_url: string, init?: RequestInit) =>
          new Response(null, { status: init?.method === "POST" ? 200 : 503 }),
      ) as unknown as typeof fetch,
    });
    const env = { ...UP_ENV, ALERT_AGGREGATOR: stalledNs };
    const alertLine = JSON.stringify({
      level: "critical",
      event: "error.alert",
      fingerprint: "Stall@/",
      route: "/",
    });

    let settled = false;
    const tailWork = fx.worker
      .tail(
        [
          ...Array.from({ length: SPIKE_MIN_ERRORS }, () => fetchTrace(500, T0)),
          fetchTrace(500, T0, MAIN_SCRIPT, SHA_A, [
            { level: "error", timestamp: T0, message: [alertLine] },
          ]),
        ],
        env,
      )
      .then(() => {
        settled = true;
      });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(fx.contents()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(fx.contents().filter((c) => c.event === "error.spike")).toHaveLength(1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(15_000);
    await tailWork;
    expect(settled).toBe(true);
    expect(fx.contents().filter((c) => c.event === "error.alert")).toHaveLength(1);
    expect(ackCalls).toBe(2);

    pendingObserve.reject(new Error("late failure"));
    await Promise.resolve();

    const s1 = fx.worker.scheduled(fx.event, env);
    await vi.advanceTimersByTimeAsync(10_000);
    await s1;
    fx.advance(HEALTH_DOWN_MS + 1_000);
    const s2 = fx.worker.scheduled(fx.event, env);
    await vi.advanceTimersByTimeAsync(20_000);
    await s2;
    expect(fx.contents().filter((c) => c.event === "uptime.down")).toHaveLength(1);
    pendingHealth.resolve(new Response(null, { status: 200 }));

    let jsonStarted = 0;
    const stalledJsonNs = makeAggregatorNamespace(
      (req) =>
        new Promise<Response>((resolve) => {
          const path = new URL(req.url).pathname;
          if (path === "/spike-result" || path === "/health-result") {
            resolve(Response.json(null));
            return;
          }
          setTimeout(() => {
            resolve({
              ok: true,
              status: 200,
              json: () => {
                jsonStarted += 1;
                return deferred<unknown>().promise;
              },
            } as unknown as Response);
          }, 2_000);
        }),
    );
    const jsonFx = makeTailFixture({
      nowStart: T0,
      fetch: vi.fn(async (target: string, init?: RequestInit) =>
        healthySyntheticOrUp(target, 503, init),
      ) as unknown as typeof fetch,
    });
    const jsonEnv = { ...UP_ENV, ALERT_AGGREGATOR: stalledJsonNs };

    let observeDone = false;
    const observeWork = jsonFx.worker
      .tail(
        Array.from({ length: 5 }, () => fetchTrace(500, T0)),
        jsonEnv,
      )
      .then(() => {
        observeDone = true;
      });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(jsonStarted).toBe(1);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(observeDone).toBe(false);
    expect(jsonFx.contents()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await observeWork;
    expect(observeDone).toBe(true);
    expect(jsonFx.contents().filter((c) => c.event === "error.spike")).toHaveLength(1);

    let healthDone = false;
    const healthWork = jsonFx.worker.scheduled(jsonFx.event, jsonEnv).then(() => {
      healthDone = true;
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(jsonStarted).toBe(2);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(healthDone).toBe(false);
    expect(jsonFx.health.snapshot().downSince).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await healthWork;
    expect(healthDone).toBe(true);
    expect(jsonFx.health.snapshot().downSince).toBe(T0);
  });

  it.each([
    {
      label: "non-ok status",
      res: () => new Response("err", { status: 502 }),
      reason: "non-ok-status",
    },
    {
      label: "unparseable json",
      res: () => new Response("{bad", { status: 200 }),
      reason: "unparseable-json",
    },
    { label: "wrong shape array", res: () => Response.json([]), reason: "wrong-shape" },
    { label: "wrong shape empty object", res: () => Response.json({}), reason: "wrong-shape" },
    ...(["requests", "errors", "crashes", "error_rate", "window_seconds"] as const).flatMap(
      (field) =>
        (
          [
            ["NaN", Number.NaN],
            ["Infinity", Number.POSITIVE_INFINITY],
            ["-Infinity", Number.NEGATIVE_INFINITY],
            ["negative", -1],
            ["string", "5"],
          ] as const
        ).map(([badLabel, badValue]) => ({
          label: `spike ${field}=${badLabel}`,
          res: () => parsedJsonResponse({ ...wellFormedSpike, [field]: badValue }),
          reason: "wrong-shape",
        })),
    ),
    ...(
      [
        ["NaN", Number.NaN],
        ["Infinity", Number.POSITIVE_INFINITY],
        ["-Infinity", Number.NEGATIVE_INFINITY],
        ["negative", -5],
        ["string", "121000"],
      ] as const
    ).map(([badLabel, badValue]) => ({
      label: `health downMs=${badLabel}`,
      res: () => parsedJsonResponse({ downMs: badValue, attemptId: "health-attempt-1" }),
      reason: "wrong-shape",
    })),
  ])("warns aggregator.fallback ($label) and falls back locally", async ({ res, reason }) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const badNs = makeAggregatorNamespace(async () => res());
    const fx = makeTailFixture({
      nowStart: T0,
      fetch: vi.fn(
        async (_url: string, init?: RequestInit) =>
          new Response(null, { status: init?.method === "POST" ? 200 : 503 }),
      ) as unknown as typeof fetch,
    });
    const env = { ...UP_ENV, ALERT_AGGREGATOR: badNs };

    const errors = Array.from({ length: 5 }, () => fetchTrace(500, T0));
    await fx.worker.tail(errors.slice(0, 3), env);
    expect(fx.contents()).toEqual([]);
    await fx.worker.tail(errors.slice(3), env);
    const spike = fx.contents().find((c) => c.event === "error.spike");
    expect(spike).toMatchObject({ event: "error.spike", requests: 5, errors: 5 });
    expect(
      warn.mock.calls.some(([m]) => String(m).includes(reason) && String(m).includes("spike")),
    ).toBe(true);

    warn.mockClear();
    await fx.worker.scheduled(fx.event, env);
    expect(fx.contents().filter((c) => c.event === "uptime.down")).toEqual([]);
    expect(fx.health.snapshot().downSince).toBe(T0);
    expect(
      warn.mock.calls.some(([m]) => String(m).includes(reason) && String(m).includes("health")),
    ).toBe(true);

    fx.advance(HEALTH_DOWN_MS + 1_000);
    await fx.worker.scheduled(fx.event, env);
    expect(fx.contents().filter((c) => c.event === "uptime.down")).toEqual([
      expect.objectContaining({ event: "uptime.down", down_seconds: 121 }),
    ]);
  });
});

describe("HealthTracker ordering, boundary, recovery reset, and pending age-out", () => {
  it("gates strictly over 2 minutes, ignores strictly older samples, processes equal timestamps, and ages out pending", () => {
    const h = new HealthTracker(() => T0);
    expect(h.observe(false, T0)).toBeNull();
    expect(h.observe(true, T0)).toBeNull();
    expect(h.snapshot().downSince).toBeNull();

    expect(h.observe(false, T0)).toBeNull();
    expect(h.observe(false, T0 + HEALTH_DOWN_MS)).toBeNull();
    expect(h.observe(false, T0 + HEALTH_DOWN_MS + 1_000)).toBe(HEALTH_DOWN_MS + 1_000);
    const attempt = h.pendingAttempt();
    const beforeStale = h.snapshot();
    expect(h.observe(true, T0 + 60_000)).toBeNull();
    expect(h.snapshot()).toEqual(beforeStale);
    expect(h.pendingAttempt()).toBe(attempt);

    expect(h.observe(false, T0 + HEALTH_DOWN_MS + 60_000)).toBeNull();
    expect(h.observe(false, T0 + HEALTH_DOWN_MS + HEALTH_COOLDOWN_MS + 1_000)).toBe(
      HEALTH_DOWN_MS + HEALTH_COOLDOWN_MS + 1_000,
    );

    const snap = h.snapshot();
    const restored = new HealthTracker(() => T0);
    restored.restore(snap);
    expect(restored.snapshot()).toEqual(snap);
    expect(restored.observe(true, T0 + 60_000)).toBeNull();
    expect(restored.snapshot()).toEqual(snap);
    expect(restored.observe(true, T0 + HEALTH_DOWN_MS + HEALTH_COOLDOWN_MS + 2_000)).toBeNull();
    expect(restored.snapshot().downSince).toBeNull();
    expect(restored.observe(false, T0 + 30_000)).toBeNull();
    expect(restored.snapshot().downSince).toBeNull();

    const cooled = new HealthTracker(() => T0);
    expect(cooled.observe(false, T0)).toBeNull();
    expect(cooled.observe(false, T0 + HEALTH_DOWN_MS + 1_000)).toBe(HEALTH_DOWN_MS + 1_000);
    cooled.resolve(true, cooled.pendingAttempt());
    const expectedCooldown = T0 + HEALTH_DOWN_MS + 1_000 + HEALTH_COOLDOWN_MS;
    const cooledSnap = cooled.snapshot();
    expect(cooledSnap.cooldownUntil).toBe(expectedCooldown);
    const cooledRestored = new HealthTracker(() => T0);
    cooledRestored.restore(structuredClone(cooledSnap));
    expect(cooledRestored.snapshot().cooldownUntil).toBe(expectedCooldown);
    expect(cooledRestored.observe(false, T0 + HEALTH_DOWN_MS + 61_000)).toBeNull();
    expect(cooledRestored.observe(false, expectedCooldown + 1_000)).toBe(
      expectedCooldown + 1_000 - T0,
    );
  });

  it.each(["durable", "bad JSON shape", "503"])("%s recovery resets outage", async (mode) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const agg = makeDurableAggregator();
    let aggUp = false;
    let delayNextHealth = false;
    const forwardedHealth: Record<string, unknown>[] = [];
    const ns = makeAggregatorNamespace(async (req) => {
      if (!aggUp) return new Response(null, { status: 503 });
      if (new URL(req.url).pathname === "/health") {
        forwardedHealth.push((await req.clone().json()) as Record<string, unknown>);
        if (mode === "503") return new Response(null, { status: 503 });
        if (mode === "bad JSON shape") return Response.json({ downMs: "bad" });
        if (delayNextHealth) {
          delayNextHealth = false;
          await Promise.resolve();
          await Promise.resolve();
        }
      }
      return agg.current.fetch(req);
    });
    let upStatuses = [503];
    const fx = makeTailFixture({
      nowStart: T0,
      fetch: vi.fn(async (target: string, init?: RequestInit) => {
        if (init?.method === "POST") return new Response(null, { status: 200 });
        if (new URL(target).pathname === "/up") {
          const status = upStatuses.shift() ?? 503;
          return healthySyntheticOrUp(target, status, init);
        }
        return healthySyntheticOrUp(target, 200, init);
      }) as unknown as typeof fetch,
    });
    const env = { ...UP_ENV, ALERT_AGGREGATOR: ns };

    await fx.worker.scheduled(fx.event, env);
    expect(fx.health.snapshot().downSince).toBe(T0);

    fx.advance(60_000);
    aggUp = true;
    delayNextHealth = true;
    upStatuses = [200];
    warn.mockClear();
    await fx.worker.scheduled(fx.event, env);
    expect(fx.health.snapshot().downSince).toBeNull();
    expect(forwardedHealth).toEqual([{ ok: true, at: T0 + 60_000 }]);
    expect(warn).toHaveBeenCalledTimes(mode === "durable" ? 0 : 1);

    fx.advance(61_000);
    aggUp = false;
    upStatuses = [503, 503];
    await fx.worker.scheduled(fx.event, env);
    expect(fx.contents()).toHaveLength(0);
    expect(fx.health.snapshot().downSince).toBe(T0 + 121_000);

    fx.advance(60_000);
    aggUp = true;
    upStatuses = [503, 200];
    warn.mockClear();
    await fx.worker.scheduled(fx.event, env);
    expect(fx.health.snapshot().downSince).toBeNull();
    expect(forwardedHealth).toEqual([
      { ok: true, at: T0 + 60_000 },
      { ok: true, at: T0 + 181_000 },
    ]);
    expect(warn).toHaveBeenCalledTimes(mode === "durable" ? 0 : 1);

    fx.advance(61_000);
    aggUp = false;
    upStatuses = [503, 503];
    await fx.worker.scheduled(fx.event, env);
    expect(fx.contents()).toHaveLength(0);

    if (mode === "durable") {
      const staleFallbackAgg = makeDurableAggregator();
      let staleFallbackAggUp = false;
      const staleFallbackNs = makeAggregatorNamespace((req) =>
        staleFallbackAggUp
          ? staleFallbackAgg.current.fetch(req)
          : Promise.resolve(new Response(null, { status: 503 })),
      );
      let staleUpStatuses = [503, 503];
      const staleFx = makeTailFixture({
        nowStart: T0,
        fetch: vi.fn(async (target: string, init?: RequestInit) => {
          if (init?.method === "POST") return new Response(null, { status: 200 });
          if (new URL(target).pathname === "/up") {
            return healthySyntheticOrUp(target, staleUpStatuses.shift() ?? 503, init);
          }
          return healthySyntheticOrUp(target, 200, init);
        }) as unknown as typeof fetch,
      });
      const staleEnv = { ...UP_ENV, ALERT_AGGREGATOR: staleFallbackNs };
      await staleFx.worker.scheduled(staleFx.event, staleEnv);

      staleFx.setNow(T0 + 60_000);
      staleFallbackAggUp = true;
      staleUpStatuses = [200];
      await staleFx.worker.scheduled(staleFx.event, staleEnv);

      staleFx.setNow(T0 + 30_000);
      staleFallbackAggUp = false;
      staleUpStatuses = [503, 503];
      await staleFx.worker.scheduled(staleFx.event, staleEnv);

      staleFx.setNow(T0 + 151_000);
      staleUpStatuses = [503, 503];
      await staleFx.worker.scheduled(staleFx.event, staleEnv);
      expect(staleFx.contents()).toHaveLength(0);
    }
  });

  it("fences local vs aggregator attemptIds on spike-result and health-result", async () => {
    const aggCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
    const warnings: string[] = [];
    const warnSpy = vi.spyOn(console, "warn").mockImplementation((line: unknown) => {
      warnings.push(String(line));
    });
    const AGG_ATTEMPT = "11111111-2222-3333-4444-555555555555";
    let mode: "ok-spike" | "non-ok-json" = "ok-spike";
    const ns = makeAggregatorNamespace(async (req) => {
      const path = new URL(req.url).pathname;
      const body = (await req.json()) as Record<string, unknown>;
      aggCalls.push({ path, body });
      if (path === "/observe") {
        if (mode === "non-ok-json") return Response.json(null, { status: 500 });
        return Response.json({ ...wellFormedSpike, attemptId: AGG_ATTEMPT });
      }
      if (path === "/health") return Response.json(null, { status: 500 });
      return new Response(null, { status: 200 });
    });

    const fx = makeTailFixture({
      nowStart: T0,
      fetch: vi.fn(async (target: string, init?: RequestInit) =>
        healthySyntheticOrUp(target, 503, init),
      ) as unknown as typeof fetch,
    });
    const env = { ...UP_ENV, ALERT_AGGREGATOR: ns };

    await fx.worker.tail(
      Array.from({ length: 5 }, (_, i) => fetchTrace(500, T0 + i, MAIN_SCRIPT, SHA_A)),
      env,
    );
    expect(aggCalls.find((c) => c.path === "/spike-result")?.body).toMatchObject({
      script: MAIN_SCRIPT,
      delivered: true,
      attemptId: AGG_ATTEMPT,
    });

    aggCalls.length = 0;
    warnings.length = 0;
    mode = "non-ok-json";
    await fx.worker.tail(
      Array.from({ length: 5 }, (_, i) => fetchTrace(500, T0 + 10_000 + i, JOBS_SCRIPT, SHA_A)),
      env,
    );
    expect(
      warnings.some(
        (w) =>
          w.includes("aggregator.fallback") && w.includes("non-ok-status") && w.includes("spike"),
      ),
    ).toBe(true);
    const localSettle = aggCalls.find(
      (c) => c.path === "/spike-result" && c.body.script === JOBS_SCRIPT,
    );
    expect(localSettle?.body).toEqual({ script: JOBS_SCRIPT, delivered: true });
    expect("attemptId" in (localSettle?.body ?? {})).toBe(false);

    warnings.length = 0;
    await fx.worker.scheduled(fx.event, env);
    fx.advance(HEALTH_DOWN_MS + 1_000);
    await fx.worker.scheduled(fx.event, env);
    expect(
      warnings.some(
        (w) =>
          w.includes("aggregator.fallback") && w.includes("non-ok-status") && w.includes("health"),
      ),
    ).toBe(true);
    const healthSettle = aggCalls.find((c) => c.path === "/health-result");
    expect(healthSettle?.body).toEqual({ delivered: true });
    expect("attemptId" in (healthSettle?.body ?? {})).toBe(false);
    warnSpy.mockRestore();
  });
});
