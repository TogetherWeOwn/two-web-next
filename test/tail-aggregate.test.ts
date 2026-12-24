import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ALERT_WINDOW_MS, AlertRateLimit, alertRequestError } from "../src/alerts";
import { readWranglerConfig } from "../ci/wrangler-config.mjs";
import {
  AggregateTracker,
  BATCH_FUTURE_SLACK_MS,
  DeliveryMute,
  MAX_SOURCE_SKEW_MS,
  MUTE_MS,
  SPIKE_COOLDOWN_MS,
  SPIKE_MIN_CRASHES,
  SPIKE_MIN_ERRORS,
  SPIKE_WINDOW_MS,
  shaFromVersionTag,
} from "../tail/worker";
import {
  BASE_ENV,
  BUCKET_MS,
  JOBS_SCRIPT,
  MAIN_SCRIPT,
  SHA_A,
  SHA_B,
  T0,
  crashBatch,
  crashTrace,
  errBatch,
  fetchTrace,
  killedFetchTrace,
  makeDurableAggregator,
  makeTailFixture,
  okBatch,
} from "./helpers/tail-harness";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("shaFromVersionTag and release tagging", () => {
  it.each([
    [SHA_A, SHA_A],
    [`${SHA_A}-123456789-2`, SHA_A],
    [undefined, undefined],
    ["", undefined],
    ["manual-tag", undefined],
    [SHA_A.toUpperCase(), undefined],
    [`${SHA_A}extra`, undefined],
    [`v1-${SHA_A}`, undefined],
  ])("shaFromVersionTag(%j) -> %j", (input, expected) => {
    expect(shaFromVersionTag(input)).toBe(expected);
  });

  it("extracts build_sha from matching release-tagged log lines when scriptVersion.tag is absent and drops invalid tags", async () => {
    const fx = makeTailFixture();
    const releaseLog = {
      level: "log",
      timestamp: T0,
      message: [JSON.stringify({ event: "http.request", build_sha: SHA_A, release: SHA_A })],
    };
    await fx.worker.tail(
      Array.from({ length: SPIKE_MIN_ERRORS }, () =>
        fetchTrace(500, T0, MAIN_SCRIPT, undefined, [releaseLog]),
      ),
      BASE_ENV,
    );
    expect(fx.contents()[0]).toMatchObject({ event: "error.spike", build_sha: SHA_A });

    const invalidFx = makeTailFixture();
    const badLog = {
      level: "log",
      timestamp: T0,
      message: [JSON.stringify({ build_sha: SHA_A, release: SHA_B }), "not-json"],
    };
    await invalidFx.worker.tail(
      Array.from({ length: SPIKE_MIN_ERRORS }, () =>
        fetchTrace(500, T0, MAIN_SCRIPT, "manual-tag", [badLog]),
      ),
      BASE_ENV,
    );
    expect(invalidFx.contents()[0]).not.toHaveProperty("build_sha");
  });

  it("carries validated build_sha on error.alert summaries and omits arbitrary tags", async () => {
    const fx = makeTailFixture();
    const alertLine = JSON.stringify({
      level: "critical",
      event: "error.alert",
      fingerprint: "Boom@/",
      route: "/",
    });
    await fx.worker.tail(
      [
        fetchTrace(500, T0, MAIN_SCRIPT, SHA_A, [
          { level: "error", timestamp: T0, message: [alertLine] },
        ]),
        fetchTrace(500, T0, JOBS_SCRIPT, "not-a-sha", [
          {
            level: "error",
            timestamp: T0,
            message: [
              JSON.stringify({
                level: "critical",
                event: "queue.failing",
                job: "SyncEventToDiscord",
                attempts: 3,
              }),
            ],
          },
        ]),
      ],
      BASE_ENV,
    );
    expect(fx.contents()[0]).toMatchObject({
      event: "error.alert",
      script: MAIN_SCRIPT,
      build_sha: SHA_A,
      logs: `Workers & Pages > ${MAIN_SCRIPT} > Observability > Logs`,
    });
    expect(fx.contents()[1]).not.toHaveProperty("build_sha");
  });
});

describe("AggregateTracker spike, crash, cooldown, and script isolation", () => {
  it("pages once at >=5 errors & >=50% rate, ignores 4xx, tracks scripts separately, and cools down", async () => {
    const fx = makeTailFixture();
    await fx.worker.tail(
      [
        ...Array.from({ length: SPIKE_MIN_ERRORS - 1 }, () => fetchTrace(500)),
        ...Array.from({ length: 10 }, () => fetchTrace(404)),
        ...Array.from({ length: SPIKE_MIN_ERRORS }, () => fetchTrace(500, T0, "foreign-worker")),
      ],
      BASE_ENV,
    );
    expect(fx.contents()).toEqual([]);

    const fx2 = makeTailFixture();
    await fx2.worker.tail(
      Array.from({ length: SPIKE_MIN_ERRORS }, () => fetchTrace(500)),
      BASE_ENV,
    );
    expect(fx2.contents()).toEqual([
      {
        event: "error.spike",
        script: MAIN_SCRIPT,
        build_sha: SHA_A,
        logs: `Workers & Pages > ${MAIN_SCRIPT} > Observability > Logs`,
        window_seconds: SPIKE_WINDOW_MS / 1000,
        requests: SPIKE_MIN_ERRORS,
        errors: SPIKE_MIN_ERRORS,
        crashes: 0,
        error_rate: 1,
        timestamp: new Date(T0).toISOString(),
      },
    ]);
    expect(JSON.stringify(fx2.contents())).not.toMatch(/never-send|example\.test/);

    fx2.advance(60_000);
    await fx2.worker.tail(
      Array.from({ length: SPIKE_MIN_ERRORS }, () => fetchTrace(500, fx2.now())),
      BASE_ENV,
    );
    expect(fx2.contents()).toHaveLength(1);

    await fx2.worker.tail(
      Array.from({ length: SPIKE_MIN_ERRORS }, () => fetchTrace(500, fx2.now(), JOBS_SCRIPT)),
      BASE_ENV,
    );
    expect(fx2.contents()).toHaveLength(2);
    expect(fx2.contents()[1]).toMatchObject({ script: JOBS_SCRIPT });

    fx2.advance(SPIKE_COOLDOWN_MS);
    await fx2.worker.tail(
      Array.from({ length: SPIKE_MIN_ERRORS }, () => fetchTrace(500, fx2.now())),
      BASE_ENV,
    );
    expect(fx2.contents()).toHaveLength(3);
  });

  it("counts crash outcomes toward crash gate and excludes client disconnects", async () => {
    for (const outcome of ["exception", "exceededCpu", "exceededMemory", "scriptNotFound"]) {
      const fx = makeTailFixture();
      await fx.worker.tail([killedFetchTrace(outcome)], BASE_ENV);
      expect(fx.contents()).toHaveLength(0);
      await fx.worker.tail(
        Array.from({ length: SPIKE_MIN_CRASHES - 1 }, () => killedFetchTrace(outcome)),
        BASE_ENV,
      );
      expect(fx.contents()).toHaveLength(1);
      expect(fx.contents()[0]).toMatchObject({ crashes: SPIKE_MIN_CRASHES });
    }

    for (const outcome of ["canceled", "responseStreamDisconnected"]) {
      const fx = makeTailFixture();
      await fx.worker.tail(
        Array.from({ length: SPIKE_MIN_CRASHES + 2 }, () => killedFetchTrace(outcome)),
        BASE_ENV,
      );
      expect(fx.contents()).toHaveLength(0);
    }

    const crashFx = makeTailFixture();
    await crashFx.worker.tail(
      Array.from({ length: SPIKE_MIN_CRASHES }, () => crashTrace()),
      BASE_ENV,
    );
    expect(crashFx.contents()[0]).toMatchObject({
      requests: 0,
      errors: 0,
      crashes: SPIKE_MIN_CRASHES,
    });
  });

  it("retries failed spike delivery without consuming cooldown and ages out unresolved pending after cooldown", async () => {
    let calls = 0;
    const fx = makeTailFixture({
      fetch: vi.fn(
        async () => new Response(null, { status: ++calls === 1 ? 500 : 200 }),
      ) as unknown as typeof fetch,
    });
    await fx.worker.tail(
      Array.from({ length: SPIKE_MIN_ERRORS }, () => fetchTrace(500)),
      BASE_ENV,
    );
    expect(fx.receipts()[0]).toMatchObject({ delivery: "ops.alert.delivery_failed" });
    fx.advance(30_000);
    await fx.worker.tail(
      Array.from({ length: SPIKE_MIN_ERRORS }, () => fetchTrace(500, fx.now())),
      BASE_ENV,
    );
    expect(fx.receipts()[1]).toMatchObject({ delivery: "ops.alert.delivered" });

    const tracker = new AggregateTracker(() => T0);
    expect(tracker.observe(errBatch(T0, SPIKE_MIN_ERRORS, SHA_A))).not.toBeNull();
    expect(tracker.observe(errBatch(T0 + 60_000, SPIKE_MIN_ERRORS, SHA_A))).toBeNull();
    expect(
      tracker.observe(errBatch(T0 + SPIKE_COOLDOWN_MS, SPIKE_MIN_ERRORS, SHA_A)),
    ).not.toBeNull();
  });
});

describe("build_sha provenance and zero-count preservation", () => {
  it.each([
    {
      name: "homogeneous separate batches keep SHA A",
      batches: [errBatch(T0, SPIKE_MIN_ERRORS - 2, SHA_A), errBatch(T0 + BUCKET_MS, 2, SHA_A)],
      expectedSha: SHA_A,
    },
    {
      name: "mixed A then B omits build_sha",
      batches: [errBatch(T0, SPIKE_MIN_ERRORS - 2, SHA_A), errBatch(T0 + BUCKET_MS, 2, SHA_B)],
      expectedSha: undefined,
    },
    {
      name: "mixed B then A omits build_sha",
      batches: [errBatch(T0, SPIKE_MIN_ERRORS - 2, SHA_B), errBatch(T0 + BUCKET_MS, 2, SHA_A)],
      expectedSha: undefined,
    },
    {
      name: "healthy other-build batch in window makes attribution mixed",
      batches: [
        errBatch(T0, SPIKE_MIN_ERRORS - 1, SHA_A),
        okBatch(T0 + BUCKET_MS, 1, SHA_B),
        errBatch(T0 + 2 * BUCKET_MS, 1, SHA_A),
      ],
      expectedSha: undefined,
    },
    {
      name: "unknown earlier or later or invalid tag omits build_sha",
      batches: [
        errBatch(T0, SPIKE_MIN_ERRORS - 1, "never-send"),
        errBatch(T0 + BUCKET_MS, 1, SHA_A),
      ],
      expectedSha: undefined,
    },
    {
      name: "same-bucket mixed builds omit build_sha",
      batches: [errBatch(T0, SPIKE_MIN_ERRORS - 2, SHA_A), errBatch(T0 + 10_000, 2, SHA_B)],
      expectedSha: undefined,
    },
    {
      name: "zero-count untagged batches never wipe SHA A",
      batches: [
        okBatch(T0, 0),
        errBatch(T0, SPIKE_MIN_ERRORS - 2, SHA_A),
        okBatch(T0 + 1_000, 0),
        errBatch(T0 + BUCKET_MS, 2, SHA_A),
      ],
      expectedSha: SHA_A,
    },
    {
      name: "mixed crashes omit build_sha",
      batches: [crashBatch(T0, SPIKE_MIN_CRASHES - 1, SHA_A), crashBatch(T0 + BUCKET_MS, 1, SHA_B)],
      expectedSha: undefined,
    },
  ])("$name", ({ batches, expectedSha }) => {
    const tracker = new AggregateTracker(() => T0);
    let alert = null;
    for (const b of batches) alert = tracker.observe(b);
    expect(alert).not.toBeNull();
    if (expectedSha) {
      expect(alert?.build_sha).toBe(expectedSha);
      expect(Object.keys(alert!)[2]).toBe("build_sha");
    } else {
      expect(alert).not.toHaveProperty("build_sha");
    }
  });

  it("provenance expires with the window, merges same-bucket invocation traces, and restores safely", async () => {
    const tracker = new AggregateTracker(() => T0);
    tracker.observe(errBatch(T0, 2, SHA_A));
    const later = T0 + SPIKE_WINDOW_MS + BUCKET_MS;
    const alert = tracker.observe(errBatch(later, SPIKE_MIN_ERRORS, SHA_B));
    expect(alert?.build_sha).toBe(SHA_B);

    const restored = new AggregateTracker(() => T0);
    restored.restore({
      [MAIN_SCRIPT]: {
        buckets: [
          { at: T0, requests: 2, errors: 2, crashes: 0 },
          { at: T0, requests: 1, errors: 1, crashes: 0, buildSha: SHA_A },
        ],
        cooldownUntil: 0,
      },
    });
    expect(restored.observe(errBatch(T0 + BUCKET_MS, 2, SHA_A))).not.toHaveProperty("build_sha");

    const fx = makeTailFixture();
    await fx.worker.tail(
      [
        { scriptName: MAIN_SCRIPT, outcome: "ok", eventTimestamp: T0, logs: [] },
        ...Array.from({ length: SPIKE_MIN_ERRORS }, () => fetchTrace(500, T0, MAIN_SCRIPT, SHA_A)),
        { scriptName: MAIN_SCRIPT, outcome: "ok", eventTimestamp: T0 + 1_000, logs: [] },
      ],
      BASE_ENV,
    );
    expect(fx.contents()[0]).toMatchObject({ build_sha: SHA_A });
  });
});

describe("event-time buckets, retained window endpoint, and skew drop accounting", () => {
  it("retains windowEndAt across out-of-order, interleaved, and restored buckets and drops expired arrivals", () => {
    const tracker = new AggregateTracker(() => T0);
    expect(tracker.observe(errBatch(T0 + 4 * BUCKET_MS, 3, SHA_A))).toBeNull();
    expect(tracker.observe(errBatch(T0 + 1 * BUCKET_MS, 1, SHA_A))).toBeNull();
    expect(tracker.observe(errBatch(T0 + 2 * BUCKET_MS, 1, SHA_A))).toMatchObject({
      errors: SPIKE_MIN_ERRORS,
      build_sha: SHA_A,
    });

    const snap = tracker.snapshot();
    expect(snap[MAIN_SCRIPT]?.windowEndAt).toBe(T0 + 4 * BUCKET_MS);
    const reloaded = new AggregateTracker(() => T0);
    reloaded.restore(snap);
    reloaded.resolve(MAIN_SCRIPT, false);
    expect(reloaded.observe(errBatch(T0 - SPIKE_WINDOW_MS, SPIKE_MIN_ERRORS, SHA_A))).toBeNull();
  });

  it("drops future-skewed traces with one tail.skew_drop line per invocation and distinguishes skew vs malformed on /observe", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const fx = makeTailFixture({ nowStart: T0 });
    const farFuture = T0 + BATCH_FUTURE_SLACK_MS + 60_000;
    const withinSlack = T0 + BUCKET_MS;

    await fx.worker.tail(
      [
        crashTrace(farFuture),
        crashTrace(farFuture + 1_000),
        crashTrace(farFuture + 2_000, "foreign-worker"),
        ...Array.from({ length: SPIKE_MIN_CRASHES }, () => crashTrace(withinSlack)),
      ],
      BASE_ENV,
    );
    expect(fx.receipts().find((r) => r.event === "tail.skew_drop")).toEqual({
      event: "tail.skew_drop",
      dropped: 2,
    });
    expect(fx.contents()).toHaveLength(1);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const agg = makeDurableAggregator();
    expect((await agg.post("/observe", crashBatch(farFuture, 1))).status).toBe(400);
    expect(warn.mock.calls.at(-1)?.[0]).toContain("future-skewed");

    expect(
      (
        await agg.post("/observe", {
          script: MAIN_SCRIPT,
          at: farFuture,
          requests: -1,
          errors: 0,
          crashes: 0,
        })
      ).status,
    ).toBe(400);
    expect(warn.mock.calls.at(-1)?.[0]).toContain("malformed");

    expect((await agg.post("/observe", "{bad json")).status).toBe(400);
    expect(warn.mock.calls.at(-1)?.[0]).toContain("invalid body");

    expect((await agg.post("/observe", crashBatch(withinSlack, 1))).status).toBe(200);
  });
});

describe("DeliveryMute clock clamp", () => {
  it("clamps far-future log timestamps to wall time while keeping small source-ahead skew", async () => {
    const fx = makeTailFixture({ nowStart: T0 });
    const line = (at: number) => [
      fetchTrace(500, T0, MAIN_SCRIPT, SHA_A, [
        {
          level: "error",
          timestamp: at,
          message: [
            JSON.stringify({
              level: "critical",
              event: "error.alert",
              fingerprint: "Skew@/",
              route: "/",
            }),
          ],
        },
      ]),
    ];
    await fx.worker.tail(line(T0 + MAX_SOURCE_SKEW_MS + 600_000), BASE_ENV);
    expect(fx.contents()).toHaveLength(1);

    fx.advance(MUTE_MS);
    await fx.worker.tail(line(fx.now()), BASE_ENV);
    expect(fx.contents()).toHaveLength(2);

    const fx2 = makeTailFixture({ nowStart: T0 });
    await fx2.worker.tail(line(T0 + 30_000), BASE_ENV);
    fx2.advance(MUTE_MS);
    await fx2.worker.tail(line(fx2.now()), BASE_ENV);
    expect(fx2.contents()).toHaveLength(1);

    const limiter = new AlertRateLimit(MUTE_MS, () => T0);
    const captured: string[] = [];
    expect(
      alertRequestError(
        new Error("boom"),
        { method: "GET", route: "/" },
        { limiter, sink: (s) => captured.push(s) },
      ),
    ).toBe(true);
    expect(captured).toHaveLength(1);
    expect(ALERT_WINDOW_MS).toBe(MUTE_MS);
  });
});

describe("tail wrangler wiring", () => {
  const tail = readWranglerConfig(readFileSync("tail/wrangler.jsonc", "utf8")) as Record<
    string,
    unknown
  >;

  it("probes every minute and binds AlertAggregator in staging and production", () => {
    expect(tail.triggers).toEqual({ crons: ["* * * * *"] });
    const binding = [{ name: "ALERT_AGGREGATOR", class_name: "AlertAggregator" }];
    expect((tail.durable_objects as { bindings: unknown }).bindings).toEqual(binding);
    const production = (tail.env as Record<string, Record<string, unknown>>).production;
    expect((production?.durable_objects as { bindings: unknown } | undefined)?.bindings).toEqual(
      binding,
    );
    expect(tail.migrations).toEqual([{ tag: "v1", new_sqlite_classes: ["AlertAggregator"] }]);
    expect(production?.migrations).toEqual([
      { tag: "v1", new_sqlite_classes: ["AlertAggregator"] },
    ]);
  });
});
