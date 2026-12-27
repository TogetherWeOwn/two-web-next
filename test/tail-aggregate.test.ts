import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readWranglerConfig } from "../ci/wrangler-config.mjs";
import { ALERT_WINDOW_MS, AlertRateLimit, alertRequestError } from "../src/alerts";
import {
  AggregateTracker,
  BATCH_FUTURE_SLACK_MS,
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
  makeAggregatorNamespace,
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
      Array.from({ length: 5 }, () => fetchTrace(500, T0, MAIN_SCRIPT, null, [releaseLog])),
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
      Array.from({ length: 5 }, () => fetchTrace(500, T0, MAIN_SCRIPT, "manual-tag", [badLog])),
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
    expect(fx.receipts()[0]).toMatchObject({ build_sha: SHA_A });
    expect(fx.contents()[1]).not.toHaveProperty("build_sha");
  });
});

describe("AggregateTracker spike, crash, cooldown, and script isolation", () => {
  it("enforces exact 5-error, 50%-rate, 5-minute window, 15-minute cooldown, and script allowlist gates", async () => {
    expect(SPIKE_WINDOW_MS).toBe(300_000);
    expect(SPIKE_MIN_ERRORS).toBe(5);
    expect(SPIKE_MIN_CRASHES).toBe(5);
    expect(SPIKE_COOLDOWN_MS).toBe(900_000);

    const directTracker = new AggregateTracker(() => T0);
    expect(directTracker.observe(errBatch(T0, 5, SHA_A, "foreign-worker"))).toBeNull();
    expect(directTracker.snapshot()).toEqual({});

    const fx = makeTailFixture();
    await fx.worker.tail(
      [
        ...Array.from({ length: 4 }, () => fetchTrace(500)),
        ...Array.from({ length: 10 }, () => fetchTrace(404)),
        ...Array.from({ length: 5 }, () => fetchTrace(500, T0, "foreign-worker")),
      ],
      BASE_ENV,
    );
    expect(fx.contents()).toEqual([]);

    const lowRate = new AggregateTracker(() => T0);
    expect(
      lowRate.observe({
        script: MAIN_SCRIPT,
        at: T0,
        requests: 100,
        errors: 5,
        crashes: 0,
      }),
    ).toBeNull();

    const exactHalf = new AggregateTracker(() => T0);
    expect(
      exactHalf.observe({ script: MAIN_SCRIPT, at: T0, requests: 9, errors: 4, crashes: 0 }),
    ).toBeNull();
    expect(
      exactHalf.observe({
        script: MAIN_SCRIPT,
        at: T0 + 30_000,
        requests: 1,
        errors: 1,
        crashes: 0,
      }),
    ).toMatchObject({ requests: 10, errors: 5, crashes: 0, error_rate: 0.5, window_seconds: 300 });

    const justBelowHalf = new AggregateTracker(() => T0);
    expect(
      justBelowHalf.observe({ script: MAIN_SCRIPT, at: T0, requests: 10, errors: 4, crashes: 0 }),
    ).toBeNull();
    expect(
      justBelowHalf.observe({
        script: MAIN_SCRIPT,
        at: T0 + 30_000,
        requests: 1,
        errors: 1,
        crashes: 0,
      }),
    ).toBeNull();

    const fx2 = makeTailFixture();
    await fx2.worker.tail(
      Array.from({ length: 5 }, () => fetchTrace(500)),
      BASE_ENV,
    );
    expect(fx2.contents()).toEqual([
      {
        event: "error.spike",
        script: MAIN_SCRIPT,
        build_sha: SHA_A,
        logs: `Workers & Pages > ${MAIN_SCRIPT} > Observability > Logs`,
        window_seconds: 300,
        requests: 5,
        errors: 5,
        crashes: 0,
        error_rate: 1,
        timestamp: new Date(T0).toISOString(),
      },
    ]);
    expect(JSON.stringify(fx2.contents())).not.toMatch(/never-send|example\.test/);

    fx2.advance(899_000);
    await fx2.worker.tail(
      Array.from({ length: 5 }, () => fetchTrace(500, fx2.now())),
      BASE_ENV,
    );
    expect(fx2.contents()).toHaveLength(1);

    await fx2.worker.tail(
      Array.from({ length: 5 }, () => fetchTrace(500, fx2.now(), JOBS_SCRIPT)),
      BASE_ENV,
    );
    expect(fx2.contents()).toHaveLength(2);
    expect(fx2.contents()[1]).toMatchObject({ script: JOBS_SCRIPT });

    fx2.advance(1_000);
    await fx2.worker.tail(
      Array.from({ length: 5 }, () => fetchTrace(500, fx2.now())),
      BASE_ENV,
    );
    expect(fx2.contents()).toHaveLength(3);
  });

  it("counts crash outcomes toward crash and fetch-error gates and excludes client disconnects", async () => {
    for (const outcome of ["exception", "exceededCpu", "exceededMemory", "scriptNotFound"]) {
      const fx = makeTailFixture();
      await fx.worker.tail([killedFetchTrace(outcome)], BASE_ENV);
      expect(fx.contents()).toHaveLength(0);
      await fx.worker.tail(
        Array.from({ length: 4 }, () => killedFetchTrace(outcome)),
        BASE_ENV,
      );
      expect(fx.contents()).toHaveLength(1);
      expect(fx.contents()[0]).toMatchObject({
        requests: 5,
        errors: 5,
        crashes: 5,
        error_rate: 1,
      });
    }

    for (const outcome of ["canceled", "responseStreamDisconnected"]) {
      const fx = makeTailFixture();
      await fx.worker.tail(
        Array.from({ length: 7 }, () => killedFetchTrace(outcome)),
        BASE_ENV,
      );
      expect(fx.contents()).toHaveLength(0);
    }

    const crashFx = makeTailFixture();
    await crashFx.worker.tail(
      Array.from({ length: 4 }, () => crashTrace()),
      BASE_ENV,
    );
    expect(crashFx.contents()).toEqual([]);
    await crashFx.worker.tail([crashTrace()], BASE_ENV);
    expect(crashFx.contents()[0]).toMatchObject({
      requests: 0,
      errors: 0,
      crashes: 5,
      error_rate: 0,
    });
  });

  it("retries failed spike delivery without consuming cooldown, retries on healthy traffic while above threshold, and ages out unresolved pending after 15 minutes", async () => {
    let calls = 0;
    const fx = makeTailFixture({
      fetch: vi.fn(
        async () => new Response(null, { status: ++calls === 1 ? 500 : 200 }),
      ) as unknown as typeof fetch,
    });
    await fx.worker.tail(
      Array.from({ length: 5 }, () => fetchTrace(500, T0, MAIN_SCRIPT, SHA_A)),
      BASE_ENV,
    );
    expect(fx.receipts()[0]).toMatchObject({ delivery: "ops.alert.delivery_failed" });
    fx.advance(30_000);
    await fx.worker.tail([fetchTrace(200, fx.now(), MAIN_SCRIPT, SHA_B)], BASE_ENV);
    expect(fx.contents()).toHaveLength(2);
    expect(fx.contents()[1]).toMatchObject({
      event: "error.spike",
      requests: 6,
      errors: 5,
      error_rate: 0.833,
    });
    expect(fx.contents()[1]).not.toHaveProperty("build_sha");
    expect(fx.receipts()[1]).toMatchObject({ delivery: "ops.alert.delivered" });

    const tracker = new AggregateTracker(() => T0);
    expect(tracker.observe(errBatch(T0, 5, SHA_A))).not.toBeNull();
    expect(tracker.observe(errBatch(T0 + 899_000, 5, SHA_A))).toBeNull();
    expect(tracker.observe(errBatch(T0 + 900_000, 5, SHA_A))).not.toBeNull();
  });
});

describe("build_sha provenance and zero-count preservation", () => {
  it.each([
    {
      name: "homogeneous same-bucket batches keep SHA A",
      batches: [errBatch(T0, 3, SHA_A), errBatch(T0 + 5_000, 2, SHA_A)],
      expectedSha: SHA_A,
    },
    {
      name: "homogeneous separate batches keep SHA A",
      batches: [errBatch(T0, 3, SHA_A), errBatch(T0 + BUCKET_MS, 2, SHA_A)],
      expectedSha: SHA_A,
    },
    {
      name: "mixed A then B omits build_sha",
      batches: [errBatch(T0, 3, SHA_A), errBatch(T0 + BUCKET_MS, 2, SHA_B)],
      expectedSha: undefined,
    },
    {
      name: "mixed B then A omits build_sha",
      batches: [errBatch(T0, 3, SHA_B), errBatch(T0 + BUCKET_MS, 2, SHA_A)],
      expectedSha: undefined,
    },
    {
      name: "healthy other-build batch in window makes attribution mixed",
      batches: [
        errBatch(T0, 4, SHA_A),
        okBatch(T0 + BUCKET_MS, 1, SHA_B),
        errBatch(T0 + 2 * BUCKET_MS, 1, SHA_A),
      ],
      expectedSha: undefined,
    },
    {
      name: "unknown earlier invalid tag omits build_sha",
      batches: [errBatch(T0, 4, "never-send"), errBatch(T0 + BUCKET_MS, 1, SHA_A)],
      expectedSha: undefined,
    },
    {
      name: "unknown later invalid tag omits build_sha",
      batches: [errBatch(T0, 4, SHA_A), errBatch(T0 + BUCKET_MS, 1, "never-send")],
      expectedSha: undefined,
    },
    {
      name: "same-bucket mixed builds omit build_sha",
      batches: [errBatch(T0, 3, SHA_A), errBatch(T0 + 10_000, 2, SHA_B)],
      expectedSha: undefined,
    },
    {
      name: "homogeneous bare and suffixed tags of one SHA keep SHA A",
      batches: [errBatch(T0, 3, SHA_A), errBatch(T0 + BUCKET_MS, 2, `${SHA_A}-123-1`)],
      expectedSha: SHA_A,
    },
    {
      name: "single batch with invalid tag omits build_sha and never forwards raw tag",
      batches: [crashBatch(T0, 5, "never-send")],
      expectedSha: undefined,
    },
    {
      name: "zero-count untagged batches in earlier and same buckets never wipe SHA A",
      batches: [
        okBatch(T0 - 2 * BUCKET_MS, 0),
        okBatch(T0, 0),
        errBatch(T0, 3, SHA_A),
        okBatch(T0 + 1_000, 0),
        errBatch(T0 + BUCKET_MS, 2, SHA_A),
      ],
      expectedSha: SHA_A,
    },
    {
      name: "mixed crashes omit build_sha",
      batches: [crashBatch(T0, 4, SHA_A), crashBatch(T0 + BUCKET_MS, 1, SHA_B)],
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
      expect(JSON.stringify(alert)).not.toContain("never-send");
    }
  });

  it.each([
    {
      name: "5 errors from A followed by healthy B in one invocation omits build_sha",
      traces: [
        ...Array.from({ length: 5 }, () => fetchTrace(500, T0, MAIN_SCRIPT, SHA_A)),
        fetchTrace(200, T0, MAIN_SCRIPT, SHA_B),
      ],
      expected: { requests: 6, errors: 5, error_rate: 0.833 },
      expectedSha: undefined,
    },
    {
      name: "healthy B before 5 errors from A in one invocation omits build_sha",
      traces: [
        fetchTrace(200, T0, MAIN_SCRIPT, SHA_B),
        ...Array.from({ length: 5 }, () => fetchTrace(500, T0, MAIN_SCRIPT, SHA_A)),
      ],
      expected: { requests: 6, errors: 5 },
      expectedSha: undefined,
    },
    {
      name: "5 errors from A followed by untagged error in one invocation omits build_sha",
      traces: [
        ...Array.from({ length: 5 }, () => fetchTrace(500, T0, MAIN_SCRIPT, SHA_A)),
        fetchTrace(500, T0, MAIN_SCRIPT, null),
      ],
      expected: { requests: 6, errors: 6, error_rate: 1 },
      expectedSha: undefined,
    },
    {
      name: "untagged error before 5 errors from A in one invocation omits build_sha",
      traces: [
        fetchTrace(500, T0, MAIN_SCRIPT, null),
        ...Array.from({ length: 5 }, () => fetchTrace(500, T0, MAIN_SCRIPT, SHA_A)),
      ],
      expected: { requests: 6, errors: 6 },
      expectedSha: undefined,
    },
    {
      name: "bare and suffixed tags of one SHA in one invocation keep SHA A",
      traces: [
        ...Array.from({ length: 3 }, () => fetchTrace(500, T0, MAIN_SCRIPT, SHA_A)),
        ...Array.from({ length: 2 }, () => fetchTrace(500, T0, MAIN_SCRIPT, `${SHA_A}-123-1`)),
      ],
      expected: { requests: 5, errors: 5 },
      expectedSha: SHA_A,
    },
    {
      name: "zero-count traces before and after 5 errors from A keep SHA A",
      traces: [
        { scriptName: MAIN_SCRIPT, outcome: "ok", eventTimestamp: T0, logs: [] },
        ...Array.from({ length: 5 }, () => fetchTrace(500, T0, MAIN_SCRIPT, SHA_A)),
        { scriptName: MAIN_SCRIPT, outcome: "ok", eventTimestamp: T0 + 1_000, logs: [] },
      ],
      expected: { requests: 5, errors: 5 },
      expectedSha: SHA_A,
    },
  ])("single-invocation merge: $name", async ({ traces, expected, expectedSha }) => {
    const fx = makeTailFixture();
    await fx.worker.tail(traces, BASE_ENV);
    expect(fx.contents()).toHaveLength(1);
    expect(fx.contents()[0]).toMatchObject(expected);
    if (expectedSha) {
      expect(fx.contents()[0]).toMatchObject({ build_sha: expectedSha });
    } else {
      expect(fx.contents()[0]).not.toHaveProperty("build_sha");
    }
  });

  it("provenance expires with the window and merges duplicate restored buckets safely", () => {
    const tracker = new AggregateTracker(() => T0);
    tracker.observe(errBatch(T0, 2, SHA_A));
    const later = T0 + 300_000 + BUCKET_MS;
    const alert = tracker.observe(errBatch(later, 5, SHA_B));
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

    const restoredMixedDup = new AggregateTracker(() => T0);
    restoredMixedDup.restore({
      [MAIN_SCRIPT]: {
        buckets: [
          { at: T0, requests: 2, errors: 2, crashes: 0, buildSha: SHA_A },
          { at: T0, requests: 1, errors: 1, crashes: 0, buildSha: SHA_B },
        ],
        cooldownUntil: 0,
      },
    });
    expect(restoredMixedDup.observe(errBatch(T0 + BUCKET_MS, 2, SHA_A))).not.toHaveProperty(
      "build_sha",
    );

    const legacyTopLevel = new AggregateTracker(() => T0);
    legacyTopLevel.restore({
      [MAIN_SCRIPT]: {
        buckets: [{ at: T0, requests: 4, errors: 4, crashes: 0 }],
        cooldownUntil: 0,
        buildSha: SHA_A,
      },
    });
    const legacyAlert = legacyTopLevel.observe(errBatch(T0 + BUCKET_MS, 1, SHA_A));
    expect(legacyAlert).toMatchObject({ errors: 5 });
    expect(legacyAlert).not.toHaveProperty("build_sha");
  });
});

describe("event-time buckets in one invocation (#1203) and retained window integrity", () => {
  it("pages only the spiking script when web and jobs share a bucket", async () => {
    const fx = makeTailFixture();
    await fx.worker.tail(
      [crashTrace(), ...Array.from({ length: 5 }, () => crashTrace(T0, JOBS_SCRIPT, SHA_B))],
      BASE_ENV,
    );
    expect(fx.contents()).toEqual([
      expect.objectContaining({
        script: JOBS_SCRIPT,
        crashes: 5,
        build_sha: SHA_B,
        logs: "Workers & Pages > two-web-jobs > Observability > Logs",
      }),
    ]);
    expect(fx.receipts()[0]).toMatchObject({ script: JOBS_SCRIPT, build_sha: SHA_B });
  });

  it("preserves per-30s event-time buckets oldest-first across local and aggregator paths", async () => {
    const T = T0 + 360_000;
    const forward = makeTailFixture({ nowStart: T });
    await forward.worker.tail(
      [...Array.from({ length: 4 }, () => crashTrace(T0)), crashTrace(T)],
      BASE_ENV,
    );
    expect(forward.contents()).toEqual([]);
    expect(forward.tracker.snapshot()[MAIN_SCRIPT]?.buckets).toEqual([
      { at: T, requests: 0, errors: 0, crashes: 1, buildSha: SHA_A },
    ]);

    const fetchMixedAge = makeTailFixture({ nowStart: T });
    await fetchMixedAge.worker.tail(
      [...Array.from({ length: 4 }, () => fetchTrace(500, T0)), fetchTrace(500, T)],
      BASE_ENV,
    );
    expect(fetchMixedAge.contents()).toEqual([]);
    expect(fetchMixedAge.tracker.snapshot()[MAIN_SCRIPT]?.buckets).toEqual([
      { at: T, requests: 1, errors: 1, crashes: 0, buildSha: SHA_A },
    ]);

    const reversed = makeTailFixture({ nowStart: T });
    await reversed.worker.tail(
      [crashTrace(T), ...Array.from({ length: 4 }, () => crashTrace(T0))],
      BASE_ENV,
    );
    expect(reversed.contents()).toEqual([]);
    expect(reversed.tracker.snapshot()[MAIN_SCRIPT]?.buckets).toEqual(
      forward.tracker.snapshot()[MAIN_SCRIPT]?.buckets,
    );

    forward.setNow(T + 30_000);
    await forward.worker.tail(
      Array.from({ length: 4 }, () => crashTrace(T + 30_000)),
      BASE_ENV,
    );
    expect(forward.contents()).toHaveLength(1);
    expect(forward.contents()[0]).toMatchObject({
      event: "error.spike",
      build_sha: SHA_A,
      crashes: 5,
      timestamp: new Date(T + 30_000).toISOString(),
    });

    const inWindowReversed = makeTailFixture({ nowStart: T });
    await inWindowReversed.worker.tail(
      [
        crashTrace(T),
        crashTrace(T - 60_000),
        crashTrace(T - 60_000),
        crashTrace(T - 240_000),
        crashTrace(T - 240_000),
      ],
      BASE_ENV,
    );
    expect(inWindowReversed.contents()).toHaveLength(1);
    expect(inWindowReversed.contents()[0]).toMatchObject({
      crashes: 5,
      build_sha: SHA_A,
      timestamp: new Date(T).toISOString(),
    });

    const expiredOtherBuild = makeTailFixture({ nowStart: T });
    await expiredOtherBuild.worker.tail(
      [crashTrace(T0, MAIN_SCRIPT, SHA_B), ...Array.from({ length: 5 }, () => crashTrace(T))],
      BASE_ENV,
    );
    expect(expiredOtherBuild.contents()[0]).toMatchObject({ build_sha: SHA_A, crashes: 5 });

    const bucketSplit = makeTailFixture({ nowStart: T + 30_000 });
    await bucketSplit.worker.tail(
      [crashTrace(T), crashTrace(T + 29_999), crashTrace(T + 30_000)],
      BASE_ENV,
    );
    expect(bucketSplit.tracker.snapshot()[MAIN_SCRIPT]?.buckets.map((b) => b.at)).toEqual([
      T,
      T + 30_000,
    ]);

    vi.useFakeTimers();
    vi.setSystemTime(T);
    const agg = makeDurableAggregator();
    const observed: { method: string; at: number; crashes: number }[] = [];
    const ns = makeAggregatorNamespace(async (req) => {
      if (new URL(req.url).pathname === "/observe") {
        const cloned = req.clone();
        const body = (await cloned.json()) as { at: number; crashes: number };
        observed.push({ method: req.method, at: body.at, crashes: body.crashes });
      }
      return agg.current.fetch(req);
    });
    const aggFx = makeTailFixture({ nowStart: T });
    const aggEnv = { ...BASE_ENV, ALERT_AGGREGATOR: ns };
    await aggFx.worker.tail(
      [crashTrace(T), ...Array.from({ length: 4 }, () => crashTrace(T0))],
      aggEnv,
    );
    expect(aggFx.contents()).toEqual([]);
    expect(observed).toEqual([
      { method: "POST", at: T0, crashes: 4 },
      { method: "POST", at: T, crashes: 1 },
    ]);

    observed.length = 0;
    const agg2 = makeDurableAggregator();
    const ns2 = makeAggregatorNamespace(async (req) => {
      if (new URL(req.url).pathname === "/observe") {
        const cloned = req.clone();
        const body = (await cloned.json()) as { at: number; crashes: number };
        observed.push({ method: req.method, at: body.at, crashes: body.crashes });
      }
      return agg2.current.fetch(req);
    });
    const aggFx2 = makeTailFixture({ nowStart: T });
    await aggFx2.worker.tail(
      [
        crashTrace(T),
        crashTrace(T - 60_000),
        crashTrace(T - 60_000),
        crashTrace(T - 240_000),
        crashTrace(T - 240_000),
      ],
      { ...BASE_ENV, ALERT_AGGREGATOR: ns2 },
    );
    expect(observed.map((o) => o.at)).toEqual([T - 240_000, T - 60_000, T]);
    expect(aggFx2.contents()).toEqual([
      {
        event: "error.spike",
        script: MAIN_SCRIPT,
        logs: "Workers & Pages > two-web-next > Observability > Logs",
        window_seconds: 300,
        requests: 0,
        errors: 0,
        crashes: 5,
        error_rate: 0,
        build_sha: SHA_A,
        timestamp: new Date(T).toISOString(),
      },
    ]);
  });

  it.each([
    { label: "1ms before oldest overlapping bucket", age: 300_001, pages: false },
    { label: "at oldest overlapping bucket", age: 300_000, pages: true },
    { label: "1ms inside oldest overlapping bucket", age: 299_999, pages: true },
  ])("preserves bucket-end boundary ($label)", ({ age, pages }) => {
    const tracker = new AggregateTracker(() => T0);
    expect(tracker.observe(crashBatch(T0, 4))).toBeNull();
    const res = tracker.observe(crashBatch(T0 - age, 1));
    if (pages) expect(res).toMatchObject({ crashes: 5 });
    else {
      expect(res).toBeNull();
      expect(tracker.snapshot()[MAIN_SCRIPT]?.buckets).toEqual([
        { at: T0, requests: 0, errors: 0, crashes: 4 },
      ]);
    }
  });

  it("evicts first bucket one bucket past 5 minutes and coalesces interleaved/restored buckets", () => {
    const atEdge = new AggregateTracker(() => T0);
    expect(atEdge.observe(crashBatch(T0, 4))).toBeNull();
    expect(atEdge.observe(crashBatch(T0 + 300_000, 1))).toMatchObject({ crashes: 5 });

    const pastEdge = new AggregateTracker(() => T0);
    expect(pastEdge.observe(crashBatch(T0, 4))).toBeNull();
    expect(pastEdge.observe(crashBatch(T0 + 330_000, 1))).toBeNull();
    expect(pastEdge.snapshot()[MAIN_SCRIPT]?.buckets).toEqual([
      { at: T0 + 330_000, requests: 0, errors: 0, crashes: 1 },
    ]);

    const interleaved = new AggregateTracker(() => T0);
    expect(interleaved.observe(crashBatch(T0, 4))).toBeNull();
    for (let i = 0; i < 42; i++) {
      expect(interleaved.observe(okBatch(T0 + (i % 2 === 0 ? 30_000 : 60_000), 1))).toBeNull();
    }
    expect(interleaved.snapshot()[MAIN_SCRIPT]?.buckets).toHaveLength(3);
    expect(interleaved.observe(crashBatch(T0 + 90_000, 1))).toMatchObject({
      requests: 42,
      crashes: 5,
    });

    const dupRestored = new AggregateTracker(() => T0);
    dupRestored.restore({
      [MAIN_SCRIPT]: {
        buckets: [
          { at: T0, requests: 0, errors: 0, crashes: 4 },
          ...Array.from({ length: 42 }, (_, i) => ({
            at: T0 + (i % 2 === 0 ? 30_000 : 60_000),
            requests: 1,
            errors: 0,
            crashes: 0,
          })),
        ],
        cooldownUntil: 0,
      },
    });
    expect(dupRestored.snapshot()[MAIN_SCRIPT]?.buckets).toHaveLength(3);
    expect(dupRestored.observe(crashBatch(T0 + 90_000, 1))).toMatchObject({
      requests: 42,
      crashes: 5,
    });
  });

  it("retains windowEndAt, legacy cooldown/pending, bucket sort order, and resetTo across snapshot/restore", () => {
    const tracker = new AggregateTracker(() => T0);
    tracker.observe(crashBatch(T0 + 15_000, 4, SHA_A));
    tracker.observe(okBatch(T0 + 20_000, 0));
    tracker.observe(okBatch(T0 - 60_000, 0));
    expect(tracker.snapshot()[MAIN_SCRIPT]?.windowEndAt).toBe(T0 + 20_000);
    expect(tracker.snapshot()[MAIN_SCRIPT]?.buckets.map((b) => b.at)).toEqual([T0 - 60_000, T0]);

    const restored = new AggregateTracker(() => T0);
    restored.restore(JSON.parse(JSON.stringify(tracker.snapshot())));
    expect(restored.snapshot()).toEqual(tracker.snapshot());
    expect(restored.observe(crashBatch(T0 - 360_000, 5, SHA_A))).toBeNull();
    expect(restored.snapshot()).toEqual(tracker.snapshot());
    expect(restored.observe(crashBatch(T0 + 30_000, 1, SHA_A))).toMatchObject({
      crashes: 5,
      build_sha: SHA_A,
    });

    const emptyWithEnd = new AggregateTracker(() => T0);
    emptyWithEnd.restore({ [MAIN_SCRIPT]: { buckets: [], cooldownUntil: 0, windowEndAt: T0 } });
    expect(emptyWithEnd.observe(crashBatch(T0 - 360_000, 5))).toBeNull();
    expect(emptyWithEnd.snapshot()[MAIN_SCRIPT]).toMatchObject({ buckets: [], windowEndAt: T0 });

    const emptyNoEnd = new AggregateTracker(() => T0);
    emptyNoEnd.restore({ [MAIN_SCRIPT]: { buckets: [], cooldownUntil: 0 } });
    expect(emptyNoEnd.snapshot()[MAIN_SCRIPT]).toEqual({ buckets: [], cooldownUntil: 0 });

    for (const badEnd of [undefined, null, "invalid", -1, Number.NaN, T0 - 60_000]) {
      const safe = new AggregateTracker(() => T0);
      safe.restore({
        [MAIN_SCRIPT]: {
          buckets: [
            { at: T0, requests: 0, errors: 0, crashes: 4 },
            { at: T0 - 360_000, requests: 100, errors: 0, crashes: 0 },
          ],
          cooldownUntil: 0,
          windowEndAt: badEnd,
        },
      });
      expect(safe.snapshot()[MAIN_SCRIPT]?.windowEndAt).toBe(T0);
      expect(safe.snapshot()[MAIN_SCRIPT]?.buckets).toHaveLength(1);
      expect(safe.observe(crashBatch(T0 - 60_000, 1))).toMatchObject({ crashes: 5, requests: 0 });
    }

    const legacyCooldown = new AggregateTracker(() => T0);
    legacyCooldown.restore({ [MAIN_SCRIPT]: { buckets: [], cooldownUntil: T0 + 900_000 } });
    expect(legacyCooldown.observe(crashBatch(T0 + 60_000, 5))).toBeNull();

    const legacyPending = new AggregateTracker(() => T0);
    legacyPending.restore({ [MAIN_SCRIPT]: { buckets: [], cooldownUntil: 0, pendingAt: T0 } });
    expect(legacyPending.observe(crashBatch(T0 + 60_000, 5))).toBeNull();
    legacyPending.resolve(MAIN_SCRIPT, false, "attempt-id-12345678");
    expect(legacyPending.observe(crashBatch(T0 + 60_000, 5))).not.toBeNull();

    const prior = structuredClone(tracker.snapshot());
    tracker.observe(crashBatch(T0 + 360_000, 5));
    tracker.observe(crashBatch(T0, 5, undefined, JOBS_SCRIPT));
    tracker.resetTo(prior);
    expect(tracker.snapshot()).toEqual(prior);

    const independentClocks = new AggregateTracker(() => T0 + 360_000);
    expect(independentClocks.observe(okBatch(T0 + 360_000, 1, SHA_A, MAIN_SCRIPT))).toBeNull();
    expect(independentClocks.observe(crashBatch(T0 + 300_000, 4, SHA_B, JOBS_SCRIPT))).toBeNull();
    expect(independentClocks.observe(crashBatch(T0, 1, SHA_B, JOBS_SCRIPT))).toMatchObject({
      script: JOBS_SCRIPT,
      crashes: 5,
    });
  });

  it("drops future-skewed traces without counting them, enforces exact slack boundary, and validates /observe payloads", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const fx = makeTailFixture({ nowStart: T0 });
    const farFuture = T0 + BATCH_FUTURE_SLACK_MS + 60_000;
    const atBoundary = T0 + BATCH_FUTURE_SLACK_MS;

    await fx.worker.tail(
      [
        ...Array.from({ length: 4 }, () => crashTrace(T0)),
        crashTrace(farFuture),
        crashTrace(farFuture, JOBS_SCRIPT),
      ],
      BASE_ENV,
    );
    expect(fx.contents()).toEqual([]);
    expect(fx.receipts()).toEqual([{ event: "tail.skew_drop", dropped: 2 }]);

    await fx.worker.tail(
      [crashTrace(atBoundary), crashTrace(farFuture, "foreign-worker")],
      BASE_ENV,
    );
    expect(fx.contents()).toHaveLength(1);
    expect(fx.contents()[0]).toMatchObject({ crashes: 5 });
    expect(fx.receipts().filter((r) => r.event === "tail.skew_drop")).toHaveLength(1);

    await fx.worker.tail(
      [crashTrace(farFuture), fetchTrace(500, farFuture), fetchTrace(200, farFuture)],
      BASE_ENV,
    );
    expect(fx.receipts().filter((r) => r.event === "tail.skew_drop")).toEqual([
      { event: "tail.skew_drop", dropped: 2 },
      { event: "tail.skew_drop", dropped: 3 },
    ]);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const agg = makeDurableAggregator();
    const skewed = { ...crashBatch(farFuture, 1), note: "never-log" };
    expect((await agg.post("/observe", skewed)).status).toBe(400);
    expect(warn.mock.calls.at(-1)?.[0]).toContain("future-skewed");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("never-log");
    expect(agg.store.get("scripts")).toBeUndefined();

    const malformedCases: [string, unknown][] = [
      ["array", [MAIN_SCRIPT, T0, 1, 0, 0]],
      ["null", null],
      ["unknown script", { script: "foreign-worker", at: T0, requests: 1, errors: 0, crashes: 0 }],
      [
        "unknown script future",
        { script: "foreign-worker", at: farFuture, requests: 1, errors: 0, crashes: 0 },
      ],
      [
        "errors exceed requests+crashes",
        { script: MAIN_SCRIPT, at: T0, requests: 1, errors: 5, crashes: 0, note: "never-log" },
      ],
      [
        "errors exceed requests+crashes future",
        { script: MAIN_SCRIPT, at: farFuture, requests: 1, errors: 5, crashes: 0 },
      ],
      [
        "negative count future",
        { script: MAIN_SCRIPT, at: farFuture, requests: -1, errors: 0, crashes: 0 },
      ],
      ["missing timestamp", { script: MAIN_SCRIPT, requests: 1, errors: 0, crashes: 0 }],
    ];
    for (const [label, payload] of malformedCases) {
      warn.mockClear();
      const res = await agg.post("/observe", payload);
      expect(res.status, label).toBe(400);
      const logged = warn.mock.calls.map(([m]) => String(m)).join("\n");
      expect(JSON.stringify(warn.mock.calls), label).not.toContain("never-log");
      expect(logged, label).toContain("malformed");
      expect(logged, label).not.toContain("future-skewed");
    }

    warn.mockClear();
    expect((await agg.post("/observe", '{"script":"never-log",')).status).toBe(400);
    expect(warn.mock.calls.at(-1)?.[0]).toContain("invalid body");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("never-log");

    expect((await agg.post("/observe", crashBatch(atBoundary, 1))).status).toBe(200);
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
    const future = T0 + MAX_SOURCE_SKEW_MS + 600_000;
    await fx.worker.tail(line(future), BASE_ENV);
    expect(fx.contents()[0].timestamp).toBe(new Date(future).toISOString());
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
