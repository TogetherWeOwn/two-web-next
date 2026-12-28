import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AggregateTracker,
  DeliveryMute,
  HEALTH_DOWN_MS,
  HealthTracker,
  createTailWorker,
  upAttributionFromBody,
} from "../tail/worker";
import {
  BASE_ENV,
  MAIN_SCRIPT,
  SHA_A,
  SHA_B,
  T0,
  UP_ENV,
  VERSION_ID,
  WEBHOOK_URL,
  deferred,
  fetchTrace,
  makeTailFixture,
  markedBody,
  upBody,
} from "./helpers/tail-harness";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const SECRET_LEAK = `cleanup failed for ${WEBHOOK_URL} body=never-send`;

type CancelMode = "resolve" | "throw" | "reject" | "pending" | "none";

function mockResponse(
  status: number,
  headers: Record<string, string>,
  cancelMode: CancelMode = "resolve",
  bodyText?: string,
): { response: Response; cancelCalls: () => number } {
  let calls = 0;
  const body =
    cancelMode === "none"
      ? null
      : {
          cancel: () => {
            calls += 1;
            if (cancelMode === "throw") throw new Error(SECRET_LEAK);
            if (cancelMode === "reject") return Promise.reject(new Error(SECRET_LEAK));
            if (cancelMode === "pending") return deferred<void>().promise;
            return Promise.resolve();
          },
        };
  const res = {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    body,
    ...(bodyText !== undefined ? { text: async () => bodyText } : {}),
  } as unknown as Response;
  return { response: res, cancelCalls: () => calls };
}

describe("upAttributionFromBody and /up build attribution", () => {
  it.each([
    [markedBody(SHA_A, VERSION_ID), { build_sha: SHA_A, version_id: VERSION_ID }],
    [upBody({ commit: SHA_A, version_id: "not-a-uuid" }), { build_sha: SHA_A }],
    [upBody({ commit: SHA_A, version_id: 12345 }), { build_sha: SHA_A }],
    ["", {}],
    ["not-json", {}],
    ["[]", {}],
    [JSON.stringify({ revision: "bad" }), {}],
    ["x".repeat(70_000), {}],
  ])("upAttributionFromBody(%j)", (input, expected) => {
    expect(upAttributionFromBody(input)).toEqual(expected);
  });

  it.each([
    "not-a-sha",
    SHA_A.toUpperCase(),
    SHA_A.slice(0, 12),
    `${SHA_A}a`,
    `${SHA_A}\nextra`,
    ` ${SHA_A} `,
    null,
    42,
    { sha: SHA_A },
    undefined,
  ])("rejects invalid /up commit %j", (commit) => {
    expect(upAttributionFromBody(upBody({ commit, version_id: VERSION_ID }))).toEqual({});
  });

  it("attaches /up attribution to uptime.down and synthetic.down and drops stalled or >64KB streamed bodies", async () => {
    vi.useFakeTimers();
    const cancelUp = vi.fn(async () => {
      throw new Error(SECRET_LEAK);
    });
    const builds = [SHA_A, SHA_A, SHA_A, SHA_B];
    const downFx = makeTailFixture({
      nowStart: T0,
      fetch: vi.fn(async (target: string, init?: RequestInit) => {
        if (init?.method === "POST") return new Response(null, { status: 200 });
        const path = new URL(target).pathname;
        if (path === "/up") {
          const response = new Response(markedBody(builds.shift(), VERSION_ID), {
            status: 503,
            headers: { "x-two-origin": "two-web-next", "content-type": "application/json" },
          });
          vi.spyOn(response.body!, "cancel").mockImplementation(cancelUp);
          return response;
        }
        return path === "/login"
          ? new Response(null, { status: 302, headers: { location: "/auth/discord" } })
          : new Response("<main>ok</main>", {
              status: 200,
              headers: { "content-type": "text/html" },
            });
      }) as unknown as typeof fetch,
    });
    await downFx.worker.scheduled(downFx.event, UP_ENV);
    downFx.advance(HEALTH_DOWN_MS + 1_000);
    await downFx.worker.scheduled(downFx.event, UP_ENV);
    expect(cancelUp).toHaveBeenCalledTimes(4);
    expect(downFx.receipts()[0]).toMatchObject({ build_sha: SHA_B, version_id: VERSION_ID });
    expect(downFx.contents()[0]).toMatchObject({
      status: 503,
      event: "uptime.down",
      build_sha: SHA_B,
      version_id: VERSION_ID,
    });

    let commit = SHA_A;
    const failedChecks: ReturnType<typeof mockResponse>[] = [];
    const synAttributedFx = makeTailFixture({
      nowStart: T0,
      fetch: vi.fn(async (target: string, init?: RequestInit) => {
        if (init?.method === "POST") return new Response(null, { status: 200 });
        const path = new URL(target).pathname;
        if (path === "/up") {
          return new Response(markedBody(commit, VERSION_ID), {
            status: 200,
            headers: { "x-two-origin": "two-web-next", "content-type": "application/json" },
          });
        }
        if (path === "/events") {
          const check = mockResponse(503, {}, "reject");
          failedChecks.push(check);
          return check.response;
        }
        return path === "/login"
          ? new Response(null, { status: 302, headers: { location: "/auth/discord" } })
          : new Response("<main>ok</main>", {
              status: 200,
              headers: { "content-type": "text/html" },
            });
      }) as unknown as typeof fetch,
    });
    await synAttributedFx.worker.scheduled(synAttributedFx.event, UP_ENV);
    expect(synAttributedFx.contents()[0]).toMatchObject({
      event: "synthetic.down",
      check: "/events",
      status: 503,
      build_sha: SHA_A,
      version_id: VERSION_ID,
    });

    commit = SHA_B;
    await synAttributedFx.worker.scheduled(synAttributedFx.event, UP_ENV);
    expect(failedChecks.map((check) => check.cancelCalls())).toEqual([1, 1, 1, 1]);
    expect(synAttributedFx.contents()).toHaveLength(1);
    expect(synAttributedFx.receipts()).toEqual([
      expect.objectContaining({ build_sha: SHA_A, version_id: VERSION_ID }),
    ]);

    let pullCount = 0;
    const oversizedFx = makeTailFixture({
      nowStart: T0,
      fetch: vi.fn(async (target: string, init?: RequestInit) => {
        if (init?.method === "POST") return new Response(null, { status: 200 });
        const path = new URL(target).pathname;
        if (path === "/up") {
          const chunk = new TextEncoder().encode("x".repeat(16_384));
          const stream = new ReadableStream({
            pull(c) {
              pullCount += 1;
              if (pullCount <= 10) c.enqueue(chunk);
              else c.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "x-two-origin": "two-web-next", "content-type": "application/json" },
          });
        }
        if (path === "/events") return new Response("down", { status: 500 });
        return path === "/login"
          ? new Response(null, { status: 302, headers: { location: "/auth/discord" } })
          : new Response("<main>ok</main>", {
              status: 200,
              headers: { "content-type": "text/html" },
            });
      }) as unknown as typeof fetch,
    });
    await oversizedFx.worker.scheduled(oversizedFx.event, UP_ENV);
    const overSyn = oversizedFx.contents().find((c) => c.event === "synthetic.down");
    expect(overSyn).toMatchObject({ event: "synthetic.down", check: "/events", status: 500 });
    expect(overSyn).not.toHaveProperty("build_sha");
    expect(overSyn).not.toHaveProperty("version_id");
    expect(pullCount).toBeLessThanOrEqual(6);

    let upStatus = 200;
    const stalledFx = makeTailFixture({
      nowStart: T0,
      fetch: vi.fn(async (target: string, init?: RequestInit) => {
        if (init?.method === "POST") return new Response(null, { status: 200 });
        const path = new URL(target).pathname;
        if (path === "/up") {
          const stream = new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode('{"revision":'));
            },
          });
          return new Response(stream, {
            status: upStatus,
            headers: { "x-two-origin": "two-web-next", "content-type": "application/json" },
          });
        }
        if (path === "/events") return new Response("down", { status: 500 });
        return path === "/login"
          ? new Response(null, { status: 302, headers: { location: "/auth/discord" } })
          : new Response("<main>ok</main>", {
              status: 200,
              headers: { "content-type": "text/html" },
            });
      }) as unknown as typeof fetch,
    });
    const run = stalledFx.worker.scheduled(stalledFx.event, UP_ENV);
    await vi.advanceTimersByTimeAsync(5_000);
    await run;
    const syn = stalledFx.contents().find((c) => c.event === "synthetic.down");
    expect(syn).toMatchObject({ event: "synthetic.down", check: "/events", status: 500 });
    expect(syn).not.toHaveProperty("build_sha");

    upStatus = 503;
    for (const elapsed of [60_000, HEALTH_DOWN_MS + 1_000]) {
      stalledFx.advance(elapsed);
      const red = stalledFx.worker.scheduled(stalledFx.event, UP_ENV);
      await vi.advanceTimersByTimeAsync(5_000);
      await red;
    }
    const outage = stalledFx.contents().find((c) => c.event === "uptime.down");
    expect(outage).toMatchObject({ status: 503, down_seconds: 121 });
    expect(outage).not.toHaveProperty("build_sha");
    expect(outage).not.toHaveProperty("version_id");
  });
});

describe("scheduled GET cleanup, content-type, transport errors, and header settlement", () => {
  it.each<CancelMode>(["resolve", "throw", "reject", "pending", "none"])(
    "cleanup mode %s cancels every GET body, catches wrong /events content-type, and leaks no secrets",
    async (mode) => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      const trackedMocks: Array<{ path: string; cancelCalls: () => number }> = [];
      try {
        const fx = makeTailFixture({
          nowStart: T0,
          fetch: vi.fn(async (target: string, init?: RequestInit) => {
            if (init?.method === "POST") return new Response(null, { status: 200 });
            const path = new URL(target).pathname;
            expect(init?.signal, path).toBeInstanceOf(AbortSignal);
            const created =
              path === "/up"
                ? mockResponse(200, { "x-two-origin": "two-web-next" }, mode)
                : path === "/login"
                  ? mockResponse(302, { location: "/auth/discord" }, mode)
                  : path === "/events"
                    ? mockResponse(200, { "content-type": "application/json" }, mode)
                    : mockResponse(200, { "content-type": "text/html" }, mode);
            trackedMocks.push({ path, cancelCalls: created.cancelCalls });
            return created.response;
          }) as unknown as typeof fetch,
        });
        await fx.worker.scheduled(fx.event, UP_ENV);
        await Promise.resolve();
        expect(fx.contents().filter((c) => c.event === "uptime.down")).toHaveLength(0);
        expect(fx.contents().filter((c) => c.event === "synthetic.down")).toEqual([
          {
            event: "synthetic.down",
            check: "/events",
            target: "next.togetherweown.com",
            status: 200,
            timestamp: expect.any(String),
          },
        ]);
        expect(
          fx.spanLines
            .map((l) => JSON.parse(l))
            .filter((s) => s.operation === "probe:/events")
            .map((s) => s.result),
        ).toEqual(["wrong_content_type", "wrong_content_type"]);
        if (mode !== "none") {
          expect(trackedMocks.length).toBeGreaterThanOrEqual(6);
          for (const m of trackedMocks) expect(m.cancelCalls(), m.path).toBe(1);
        }
        expect(JSON.stringify([...fx.sinkLines, ...fx.spanLines])).not.toContain("never-send");
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    },
  );

  it("retries rejected /up GETs and pages once after 121 seconds of transport errors", async () => {
    const send = vi.fn<typeof fetch>(async (_target, init) => {
      if (init?.method === "POST") return new Response(null);
      throw new Error(SECRET_LEAK);
    });
    const fx = makeTailFixture({ fetch: send });
    for (const elapsed of [60_000, 120_000, 181_000]) {
      fx.setNow(T0 + elapsed);
      await fx.worker.scheduled(fx.event, UP_ENV);
    }

    const gets = send.mock.calls.filter(([, init]) => init?.method === "GET");
    expect(gets.map(([target]) => target)).toEqual(Array(6).fill(UP_ENV.UPTIME_URL));
    expect(fx.sleeps).toEqual([10_000, 10_000, 10_000]);
    expect(fx.contents()).toEqual([
      { event: "uptime.down", status: 0, down_seconds: 121, timestamp: expect.any(String) },
    ]);
    expect(JSON.stringify([...fx.sinkLines, ...fx.spanLines])).not.toContain("never-send");
  });

  it("records transport_error on rejected probe GETs and enforces exact 10000ms probe deadline, retry sleep, and late cleanup", async () => {
    vi.useFakeTimers();
    const transportFx = makeTailFixture({
      nowStart: T0,
      fetch: vi.fn(async (target: string, init?: RequestInit) => {
        if (init?.method === "POST") return new Response(null, { status: 200 });
        const path = new URL(target).pathname;
        if (path === "/up") {
          return new Response(null, { status: 200, headers: { "x-two-origin": "two-web-next" } });
        }
        if (path === "/join") throw new Error(SECRET_LEAK);
        return path === "/login"
          ? new Response(null, { status: 302, headers: { location: "/auth/discord" } })
          : new Response("<main>ok</main>", {
              status: 200,
              headers: { "content-type": "text/html" },
            });
      }) as unknown as typeof fetch,
    });
    await transportFx.worker.scheduled(transportFx.event, UP_ENV);
    expect(
      transportFx.spanLines
        .map((l) => JSON.parse(l))
        .filter((s) => s.operation === "probe:/join")
        .map((s) => s.result),
    ).toEqual(["transport_error", "transport_error"]);
    expect(transportFx.contents()[0]).toMatchObject({
      event: "synthetic.down",
      check: "/join",
      status: 0,
    });
    expect(JSON.stringify([...transportFx.sinkLines, ...transportFx.spanLines])).not.toContain(
      "never-send",
    );

    const stalledUp = deferred<Response>();
    const stalledEvents = [deferred<Response>(), deferred<Response>()];
    let eventsCalls = 0;
    const retrySleep = deferred<void>();
    let upCalls = 0;
    const sleeps: number[] = [];
    const spanLines: string[] = [];
    const sinkLines: string[] = [];
    const posts: [string, RequestInit][] = [];
    const send = vi.fn((target: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        posts.push([target, init]);
        return Promise.resolve(new Response(null, { status: 200 }));
      }
      const path = new URL(target).pathname;
      if (path === "/up") {
        upCalls += 1;
        return upCalls === 1
          ? stalledUp.promise
          : Promise.resolve(
              new Response(markedBody(), {
                status: 200,
                headers: { "x-two-origin": "two-web-next" },
              }),
            );
      }
      if (path === "/events") return stalledEvents[eventsCalls++]!.promise;
      if (path === "/join") return Promise.resolve(new Response("bad", { status: 500 }));
      if (path === "/login") {
        return Promise.resolve(
          new Response(null, { status: 302, headers: { location: "/auth/discord" } }),
        );
      }
      return Promise.resolve(
        new Response("<main>ok</main>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
      );
    }) as unknown as typeof fetch;

    const worker = createTailWorker({
      fetch: send,
      sink: (line) => sinkLines.push(line),
      spanSink: (line) => spanLines.push(line),
      mute: new DeliveryMute(() => T0),
      tracker: new AggregateTracker(() => T0),
      health: new HealthTracker(() => T0),
      now: () => T0,
      sleep: (ms) => {
        sleeps.push(ms);
        return sleeps.length === 1 ? retrySleep.promise : Promise.resolve();
      },
    });
    const event = { cron: "* * * * *", scheduledTime: T0, noRetry() {} };
    const work = worker.scheduled(event, UP_ENV);

    await vi.advanceTimersByTimeAsync(9_999);
    expect(upCalls).toBe(1);
    expect(sleeps).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(sleeps).toEqual([10_000]);
    expect(upCalls).toBe(1);

    retrySleep.resolve();
    await vi.advanceTimersByTimeAsync(25_000);
    await work;

    expect(upCalls).toBe(2);
    const contents = posts.map(([, init]) =>
      JSON.parse(JSON.parse(init.body as string).content as string),
    );
    expect(contents.map((c) => c.check).sort()).toEqual(["/events", "/join"]);
    const eventsSpan = spanLines
      .map((l) => JSON.parse(l))
      .find((s) => s.operation === "probe:/events");
    expect(eventsSpan?.result).toBe("timeout");

    stalledUp.reject(new Error(SECRET_LEAK));
    const lateMocks = stalledEvents.map(() =>
      mockResponse(200, { "content-type": "text/html" }, "resolve"),
    );
    stalledEvents.forEach((d, i) => d.resolve(lateMocks[i]!.response));
    await Promise.resolve();
    await Promise.resolve();
    for (const m of lateMocks) expect(m.cancelCalls()).toBe(1);

    const lateUp503Deferred = deferred<Response>();
    let lateUpCalls = 0;
    const lateUpFx = makeTailFixture({
      nowStart: T0,
      fetch: vi.fn((target: string, init?: RequestInit) => {
        if (init?.method === "POST") return Promise.resolve(new Response(null, { status: 200 }));
        const path = new URL(target).pathname;
        if (path === "/up") {
          lateUpCalls += 1;
          return lateUpCalls === 1
            ? lateUp503Deferred.promise
            : Promise.resolve(
                new Response(markedBody(), {
                  status: 200,
                  headers: { "x-two-origin": "two-web-next" },
                }),
              );
        }
        if (path === "/login") {
          return Promise.resolve(
            new Response(null, { status: 302, headers: { location: "/auth/discord" } }),
          );
        }
        return Promise.resolve(
          new Response("<main>ok</main>", {
            status: 200,
            headers: { "content-type": "text/html" },
          }),
        );
      }) as unknown as typeof fetch,
    });
    const lateUpWork = lateUpFx.worker.scheduled(lateUpFx.event, UP_ENV);
    await vi.advanceTimersByTimeAsync(10_000);
    await lateUpWork;
    const late503 = mockResponse(503, {}, "resolve");
    lateUp503Deferred.resolve(late503.response);
    await Promise.resolve();
    await Promise.resolve();
    expect(lateUpCalls).toBe(2);
    expect(late503.cancelCalls()).toBe(1);
    expect(lateUpFx.contents()).toHaveLength(0);
  });
});

describe("webhook delivery settlement, redirect mode, and cleanup", () => {
  it.each([
    {
      name: "2xx with clean cancel delivers and mutes",
      status: 200,
      cancel: "resolve" as CancelMode,
      expectedDelivered: true,
    },
    {
      name: "2xx with rejecting cancel delivers and mutes",
      status: 200,
      cancel: "reject" as CancelMode,
      expectedDelivered: true,
    },
    {
      name: "2xx with never-settling cancel delivers and mutes",
      status: 200,
      cancel: "pending" as CancelMode,
      expectedDelivered: true,
    },
    {
      name: "redirect with pending cancel fails and does not mute",
      status: 302,
      cancel: "pending" as CancelMode,
      expectedDelivered: false,
    },
    {
      name: "500 with rejecting cancel fails and does not mute",
      status: 500,
      cancel: "reject" as CancelMode,
      expectedDelivered: false,
    },
  ])("ordinary and scheduled webhook: $name", async ({ status, cancel, expectedDelivered }) => {
    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown) => unhandled.push(r);
    process.on("unhandledRejection", onUnhandled);
    const postMocks: Array<{ cancelCalls: () => number; redirect?: RequestInit["redirect"] }> = [];
    try {
      const fx = makeTailFixture({
        nowStart: T0,
        fetch: vi.fn(async (target: string, init?: RequestInit) => {
          if (init?.method === "POST") {
            const created = mockResponse(status, {}, cancel);
            postMocks.push({ cancelCalls: created.cancelCalls, redirect: init.redirect });
            return created.response;
          }
          const path = new URL(target).pathname;
          if (path === "/up")
            return new Response(null, {
              status: 200,
              headers: { "x-two-origin": "two-web-next" },
            });
          if (path === "/events") return new Response("fail", { status: 500 });
          if (path === "/login")
            return new Response(null, { status: 302, headers: { location: "/auth/discord" } });
          return new Response("<main>ok</main>", {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        }) as unknown as typeof fetch,
      });

      const alertLine = JSON.stringify({
        level: "critical",
        event: "error.alert",
        fingerprint: `Hook-${status}-${cancel}@/`,
        route: "/",
      });
      const traces = [
        fetchTrace(500, T0, MAIN_SCRIPT, SHA_A, [
          { level: "error", timestamp: T0, message: [alertLine] },
        ]),
      ];

      await fx.worker.tail(traces, BASE_ENV);
      await fx.worker.tail(traces, BASE_ENV);
      const alertReceipts = fx.receipts().filter((r) => r.event === "error.alert");
      expect(alertReceipts).toHaveLength(expectedDelivered ? 1 : 2);
      expect(alertReceipts[0]?.delivery).toBe(
        expectedDelivered ? "ops.alert.delivered" : "ops.alert.delivery_failed",
      );

      await fx.worker.scheduled(fx.event, UP_ENV);
      await fx.worker.scheduled(fx.event, UP_ENV);
      const synReceipts = fx.receipts().filter((r) => r.event === "synthetic.down");
      expect(synReceipts).toHaveLength(expectedDelivered ? 1 : 2);
      expect(postMocks.length).toBe(expectedDelivered ? 2 : 4);
      for (const m of postMocks) {
        expect(m.cancelCalls()).toBe(1);
        expect(m.redirect).toBe("manual");
      }
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("enforces exact 5000ms webhook deadline on ordinary and scheduled paths, clears timers, frees mute, and swallows late rejections", async () => {
    vi.useFakeTimers();
    const stalledOrdinary = deferred<Response>();
    const ordinaryStarted = deferred<void>();
    let ordinaryPosts = 0;
    const ordinaryFx = makeTailFixture({
      nowStart: T0,
      fetch: vi.fn((_target: string, init?: RequestInit) => {
        if (init?.method === "POST") {
          ordinaryPosts += 1;
          if (ordinaryPosts === 1) {
            ordinaryStarted.resolve();
            return stalledOrdinary.promise;
          }
          return Promise.resolve(new Response(null, { status: 200 }));
        }
        return Promise.resolve(new Response(null, { status: 200 }));
      }) as unknown as typeof fetch,
    });
    const alertLine = JSON.stringify({
      level: "critical",
      event: "error.alert",
      fingerprint: "StallOrdinary@/",
      route: "/",
    });
    const traces = [
      fetchTrace(500, T0, MAIN_SCRIPT, SHA_A, [
        { level: "error", timestamp: T0, message: [alertLine] },
      ]),
    ];

    let ordinarySettled = false;
    const ordinaryWork = ordinaryFx.worker.tail(traces, BASE_ENV).then(() => {
      ordinarySettled = true;
    });
    await ordinaryStarted.promise;
    await vi.advanceTimersByTimeAsync(4_999);
    expect(ordinarySettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await ordinaryWork;
    expect(ordinarySettled).toBe(true);
    expect(ordinaryFx.receipts()[0]).toMatchObject({
      event: "error.alert",
      delivery: "ops.alert.delivery_failed",
    });

    stalledOrdinary.reject(new Error(SECRET_LEAK));
    await Promise.resolve();

    await ordinaryFx.worker.tail(traces, BASE_ENV);
    expect(ordinaryFx.receipts()[1]).toMatchObject({
      event: "error.alert",
      delivery: "ops.alert.delivered",
    });
    expect(vi.getTimerCount()).toBe(0);

    const stalledPost = deferred<Response>();
    let postCount = 0;
    const fx = makeTailFixture({
      nowStart: T0,
      fetch: vi.fn((target: string, init?: RequestInit) => {
        if (init?.method === "POST") {
          postCount += 1;
          return postCount === 1
            ? stalledPost.promise
            : Promise.resolve(new Response(null, { status: 200 }));
        }
        const path = new URL(target).pathname;
        if (path === "/up")
          return Promise.resolve(
            new Response(null, { status: 200, headers: { "x-two-origin": "two-web-next" } }),
          );
        if (path === "/events") return Promise.resolve(new Response("fail", { status: 500 }));
        if (path === "/login")
          return Promise.resolve(
            new Response(null, { status: 302, headers: { location: "/auth/discord" } }),
          );
        return Promise.resolve(
          new Response("<main>ok</main>", {
            status: 200,
            headers: { "content-type": "text/html" },
          }),
        );
      }) as unknown as typeof fetch,
    });

    let settled = false;
    const work1 = fx.worker.scheduled(fx.event, UP_ENV).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await work1;
    expect(settled).toBe(true);
    expect(fx.receipts()[0]).toMatchObject({ delivery: "ops.alert.delivery_failed" });

    stalledPost.reject(new Error(SECRET_LEAK));
    await Promise.resolve();

    await fx.worker.scheduled(fx.event, UP_ENV);
    expect(fx.receipts()[1]).toMatchObject({ delivery: "ops.alert.delivered" });
    expect(vi.getTimerCount()).toBe(0);
  });
});
