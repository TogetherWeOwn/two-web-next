import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HEALTH_COOLDOWN_MS,
  HEALTH_DOWN_MS,
  HealthTracker,
  SPIKE_COOLDOWN_MS,
  SPIKE_MIN_ERRORS,
} from "../tail/worker";
import {
  BASE_ENV,
  JOBS_SCRIPT,
  MAIN_SCRIPT,
  SHA_A,
  T0,
  UP_ENV,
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

describe("AlertAggregator Durable Object persistence, validation, and attempt fencing", () => {
  it("persists counts across DO restarts and rejects unknown routes, bad methods, and invalid payloads", async () => {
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
    expect((await agg.post("/health", { ok: "yes", at: T0 })).status).toBe(400);

    const first = await agg.post("/observe", errBatch(T0, SPIKE_MIN_ERRORS - 2, SHA_A));
    expect(await first.json()).toBeNull();

    agg.restart();
    const second = await agg.post("/observe", errBatch(T0 + 30_000, 2, SHA_A));
    const payload = (await second.json()) as { event: string; attemptId: string };
    expect(payload).toMatchObject({ event: "error.spike", build_sha: SHA_A });
    expect(payload.attemptId).toBeTruthy();

    await agg.post("/spike-result", {
      script: MAIN_SCRIPT,
      delivered: true,
      attemptId: "wrong-attempt-id-0000",
    });
    expect(agg.current.fetch).toBeTypeOf("function");
    expect(
      await (await agg.post("/observe", errBatch(T0 + 60_000, SPIKE_MIN_ERRORS, SHA_A))).json(),
    ).toBeNull();

    await agg.post("/spike-result", {
      script: MAIN_SCRIPT,
      delivered: false,
      attemptId: payload.attemptId,
    });
    const retry = (await (
      await agg.post("/observe", errBatch(T0 + 60_000, SPIKE_MIN_ERRORS, SHA_A))
    ).json()) as { event: string; attemptId: string };
    expect(retry.event).toBe("error.spike");
    expect(retry.attemptId).not.toBe(payload.attemptId);

    await agg.post("/spike-result", { script: MAIN_SCRIPT, delivered: true });
    vi.setSystemTime(T0 + 90_000);
    expect(
      await (await agg.post("/observe", errBatch(T0 + 90_000, SPIKE_MIN_ERRORS, SHA_A))).json(),
    ).toBeNull();
  });

  it("fences health attempts and rolls back state when storage.put or initial storage.get fails", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const agg = makeDurableAggregator();
    agg.storage.get.mockRejectedValueOnce(new Error("transient load failure"));
    await expect(agg.post("/observe", errBatch(T0, 1, SHA_A))).rejects.toThrow(
      "transient load failure",
    );

    const recovered = await agg.post("/observe", errBatch(T0, SPIKE_MIN_ERRORS, SHA_A));
    expect(await recovered.json()).toMatchObject({ event: "error.spike" });

    agg.storage.put.mockRejectedValueOnce(new Error("put failed"));
    await expect(
      agg.post("/observe", errBatch(T0, SPIKE_MIN_ERRORS, SHA_A, JOBS_SCRIPT)),
    ).rejects.toThrow("put failed");
    const afterRollback = await agg.post(
      "/observe",
      errBatch(T0, SPIKE_MIN_ERRORS, SHA_A, JOBS_SCRIPT),
    );
    expect(await afterRollback.json()).toMatchObject({
      script: JOBS_SCRIPT,
      errors: SPIKE_MIN_ERRORS,
    });

    await agg.post("/health", { ok: false, at: T0 });
    agg.storage.put.mockRejectedValueOnce(new Error("health put failed"));
    await expect(
      agg.post("/health", { ok: false, at: T0 + HEALTH_DOWN_MS + 1_000 }),
    ).rejects.toThrow("health put failed");
    const hRes = (await (
      await agg.post("/health", { ok: false, at: T0 + HEALTH_DOWN_MS + 1_000 })
    ).json()) as {
      downMs: number;
      attemptId: string;
    };
    expect(hRes.downMs).toBe(HEALTH_DOWN_MS + 1_000);

    await agg.post("/health-result", { delivered: true, attemptId: "stale-attempt-id-9999" });
    await agg.post("/health-result", { delivered: false, attemptId: hRes.attemptId });
    const hRetry = await (
      await agg.post("/health", { ok: false, at: T0 + HEALTH_DOWN_MS + 61_000 })
    ).json();
    expect(hRetry).toMatchObject({ downMs: HEALTH_DOWN_MS + 61_000 });
  });

  it("retries failed spike-result and health-result acknowledgements and supports local-fallback settlement", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const agg = makeDurableAggregator();
    let spikeResultCalls = 0;
    let healthResultCalls = 0;
    const flakyNs = makeAggregatorNamespace(async (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/spike-result" && ++spikeResultCalls === 1)
        return new Response(null, { status: 500 });
      if (path === "/health-result" && ++healthResultCalls === 1)
        return new Response(null, { status: 500 });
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
      Array.from({ length: SPIKE_MIN_ERRORS }, () => fetchTrace(500, T0)),
      env,
    );
    expect(spikeResultCalls).toBe(2);

    await fx.worker.scheduled(fx.event, env);
    fx.advance(HEALTH_DOWN_MS + 1_000);
    await fx.worker.scheduled(fx.event, env);
    expect(healthResultCalls).toBe(2);
  });
});

describe("aggregator stall and malformed payload fallback", () => {
  it("expires never-settling aggregator calls, falls back locally, and delivers fingerprint alerts once", async () => {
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

    const tailWork = fx.worker.tail(
      [
        ...Array.from({ length: SPIKE_MIN_ERRORS }, () => fetchTrace(500, T0)),
        fetchTrace(500, T0, MAIN_SCRIPT, SHA_A, [
          { level: "error", timestamp: T0, message: [alertLine] },
        ]),
      ],
      env,
    );
    await vi.advanceTimersByTimeAsync(20_000);
    await tailWork;
    expect(fx.contents().filter((c) => c.event === "error.alert")).toHaveLength(1);
    expect(fx.contents().filter((c) => c.event === "error.spike")).toHaveLength(1);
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
    {
      label: "non-finite spike numbers",
      res: () =>
        Response.json({
          event: "error.spike",
          script: MAIN_SCRIPT,
          requests: -1,
          errors: 5,
          crashes: 0,
          error_rate: 1,
          window_seconds: 300,
        }),
      reason: "wrong-shape",
    },
    { label: "negative downMs", res: () => Response.json({ downMs: -5 }), reason: "wrong-shape" },
  ])(
    "warns aggregator.fallback ($label) and falls back to local tracker",
    async ({ res, reason }) => {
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

      await fx.worker.tail(
        Array.from({ length: SPIKE_MIN_ERRORS }, () => fetchTrace(500, T0)),
        env,
      );
      expect(fx.contents().some((c) => c.event === "error.spike")).toBe(true);
      expect(warn.mock.calls.some(([m]) => String(m).includes(reason))).toBe(true);

      await fx.worker.scheduled(fx.event, env);
      fx.advance(HEALTH_DOWN_MS + 1_000);
      await fx.worker.scheduled(fx.event, env);
      expect(fx.contents().some((c) => c.event === "uptime.down")).toBe(true);
    },
  );
});

describe("HealthTracker ordering, boundary, recovery reset, and pending age-out", () => {
  it("gates strictly over 2 minutes, clears on healthy, ignores older observations, and ages out pending", () => {
    const h = new HealthTracker(() => T0);
    expect(h.observe(false, T0)).toBeNull();
    expect(h.observe(false, T0 + HEALTH_DOWN_MS)).toBeNull();
    expect(h.observe(true, T0 - 1_000)).toBeNull();
    expect(h.observe(false, T0 + HEALTH_DOWN_MS + 1_000)).toBe(HEALTH_DOWN_MS + 1_000);
    expect(h.observe(false, T0 + HEALTH_DOWN_MS + 60_000)).toBeNull();
    expect(h.observe(false, T0 + HEALTH_DOWN_MS + HEALTH_COOLDOWN_MS + 1_000)).toBe(
      HEALTH_DOWN_MS + HEALTH_COOLDOWN_MS + 1_000,
    );

    const snap = h.snapshot();
    const restored = new HealthTracker(() => T0);
    restored.restore(snap);
    expect(restored.snapshot()).toEqual(snap);
    expect(restored.observe(true, T0 + HEALTH_DOWN_MS + HEALTH_COOLDOWN_MS + 2_000)).toBeNull();
    expect(restored.snapshot().downSince).toBeNull();
  });

  it("aggregator-handled recovery resets local red window so later fallback starts fresh", async () => {
    let aggUp = false;
    const ns = makeAggregatorNamespace(async (req) => {
      if (!aggUp) return new Response(null, { status: 500 });
      const body = (await req.json()) as { ok: boolean };
      return Response.json(body.ok ? null : null);
    });
    let upOk = false;
    const fx = makeTailFixture({
      nowStart: T0,
      fetch: vi.fn(async (target: string, init?: RequestInit) => {
        if (init?.method === "POST") return new Response(null, { status: 200 });
        const path = new URL(target).pathname;
        if (path === "/up") {
          return upOk
            ? new Response(null, { status: 200, headers: { "x-two-origin": "two-web-next" } })
            : new Response(null, { status: 503 });
        }
        return path === "/login"
          ? new Response(null, { status: 302, headers: { location: "/auth/discord" } })
          : new Response("<main>ok</main>", {
              status: 200,
              headers: { "content-type": "text/html" },
            });
      }) as unknown as typeof fetch,
    });
    const env = { ...UP_ENV, ALERT_AGGREGATOR: ns };

    await fx.worker.scheduled(fx.event, env);
    fx.advance(90_000);
    aggUp = true;
    upOk = true;
    await fx.worker.scheduled(fx.event, env);

    fx.advance(60_000);
    aggUp = false;
    upOk = false;
    await fx.worker.scheduled(fx.event, env);
    expect(fx.contents()).toHaveLength(0);
    expect(SPIKE_COOLDOWN_MS).toBeGreaterThan(0);
  });

  it("delegates spike and health to aggregator stub, falls back on non-ok JSON, and fences local vs aggregator attemptIds", async () => {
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
        if (mode === "non-ok-json") {
          return Response.json(null, { status: 500 });
        }
        return Response.json({
          event: "error.spike",
          script: MAIN_SCRIPT,
          requests: 20,
          errors: 6,
          crashes: 0,
          error_rate: 0.3,
          window_seconds: 60,
          attemptId: AGG_ATTEMPT,
        });
      }
      if (path === "/health") {
        return Response.json(null, { status: 500 });
      }
      return new Response(null, { status: 200 });
    });

    const fx = makeTailFixture({
      nowStart: T0,
      fetch: vi.fn(async (target: string, init?: RequestInit) => {
        if (init?.method === "POST") return new Response(null, { status: 200 });
        const path = new URL(target).pathname;
        if (path === "/up") return new Response(null, { status: 503 });
        return path === "/login"
          ? new Response(null, { status: 302, headers: { location: "/auth/discord" } })
          : new Response("<main>ok</main>", {
              status: 200,
              headers: { "content-type": "text/html" },
            });
      }) as unknown as typeof fetch,
    });
    const env = { ...UP_ENV, ALERT_AGGREGATOR: ns };

    await fx.worker.tail(
      Array.from({ length: SPIKE_MIN_ERRORS }, (_, i) =>
        fetchTrace(500, T0 + i, MAIN_SCRIPT, SHA_A),
      ),
      env,
    );
    expect(fx.contents().some((c) => c.event === "error.spike")).toBe(true);
    const aggSettle = aggCalls.find((c) => c.path === "/spike-result");
    expect(aggSettle?.body).toMatchObject({
      script: MAIN_SCRIPT,
      delivered: true,
      attemptId: AGG_ATTEMPT,
    });

    aggCalls.length = 0;
    warnings.length = 0;
    mode = "non-ok-json";
    await fx.worker.tail(
      Array.from({ length: SPIKE_MIN_ERRORS }, (_, i) =>
        fetchTrace(500, T0 + 10_000 + i, JOBS_SCRIPT, SHA_A),
      ),
      env,
    );
    expect(
      warnings.some(
        (w) =>
          w.includes("aggregator.fallback") && w.includes("non-ok-status") && w.includes("spike"),
      ),
    ).toBe(true);
    expect(fx.contents().some((c) => c.event === "error.spike" && c.script === JOBS_SCRIPT)).toBe(
      true,
    );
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
    expect(fx.contents().some((c) => c.event === "uptime.down")).toBe(true);
    const healthSettle = aggCalls.find((c) => c.path === "/health-result");
    expect(healthSettle?.body).toEqual({ delivered: true });
    expect("attemptId" in (healthSettle?.body ?? {})).toBe(false);
    warnSpy.mockRestore();
  });
});
