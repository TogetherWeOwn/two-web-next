import { afterEach, describe, expect, it, vi } from "vitest";
import { HEALTH_DOWN_MS, upAttributionFromBody } from "../tail/worker";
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
    [upBody({ commit: "not-a-sha", version_id: VERSION_ID }), {}],
    ["", {}],
    ["not-json", {}],
    ["[]", {}],
    [JSON.stringify({ revision: "bad" }), {}],
    ["x".repeat(70_000), {}],
  ])("upAttributionFromBody(%j)", (input, expected) => {
    expect(upAttributionFromBody(input)).toEqual(expected);
  });

  it("attaches validated /up attribution to uptime.down and synthetic.down and tolerates stalled/oversized bodies", async () => {
    vi.useFakeTimers();
    const downFx = makeTailFixture({
      nowStart: T0,
      fetch: vi.fn(async (target: string, init?: RequestInit) => {
        if (init?.method === "POST") return new Response(null, { status: 200 });
        const path = new URL(target).pathname;
        if (path === "/up") {
          return new Response(markedBody(SHA_B, VERSION_ID), {
            status: 503,
            headers: { "x-two-origin": "two-web-next", "content-type": "application/json" },
          });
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
    expect(downFx.contents()[0]).toMatchObject({
      event: "uptime.down",
      build_sha: SHA_B,
      version_id: VERSION_ID,
    });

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
    const run = stalledFx.worker.scheduled(stalledFx.event, UP_ENV);
    await vi.advanceTimersByTimeAsync(5_000);
    await run;
    const syn = stalledFx.contents().find((c) => c.event === "synthetic.down");
    expect(syn).toMatchObject({ event: "synthetic.down", check: "/events", status: 500 });
    expect(syn).not.toHaveProperty("build_sha");
  });
});

describe("scheduled GET cleanup and header settlement", () => {
  it.each<CancelMode>(["resolve", "throw", "reject", "pending", "none"])(
    "cleanup mode %s preserves healthy and failing /up and synthetic verdicts without leaking secrets",
    async (mode) => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      try {
        const fx = makeTailFixture({
          nowStart: T0,
          fetch: vi.fn(async (target: string, init?: RequestInit) => {
            if (init?.method === "POST") return new Response(null, { status: 200 });
            const path = new URL(target).pathname;
            if (path === "/up") {
              return mockResponse(200, { "x-two-origin": "two-web-next" }, mode).response;
            }
            if (path === "/login") {
              return mockResponse(302, { location: "/auth/discord" }, mode).response;
            }
            if (path === "/events") {
              return mockResponse(503, { "content-type": "text/html" }, mode).response;
            }
            return mockResponse(200, { "content-type": "text/html" }, mode).response;
          }) as unknown as typeof fetch,
        });
        await fx.worker.scheduled(fx.event, UP_ENV);
        await Promise.resolve();
        expect(fx.contents().filter((c) => c.event === "uptime.down")).toHaveLength(0);
        expect(fx.contents().filter((c) => c.event === "synthetic.down")).toHaveLength(1);
        expect(JSON.stringify([...fx.sinkLines, ...fx.spanLines])).not.toContain("never-send");
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    },
  );

  it("settles stalled /up and synthetic GET header waits within the attempt budget without starving later routes", async () => {
    vi.useFakeTimers();
    const stalledUp = deferred<Response>();
    const stalledEvents = deferred<Response>();
    let upCalls = 0;
    const fx = makeTailFixture({
      nowStart: T0,
      fetch: vi.fn((target: string, init?: RequestInit) => {
        if (init?.method === "POST") return Promise.resolve(new Response(null, { status: 200 }));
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
        if (path === "/events") return stalledEvents.promise;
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
      }) as unknown as typeof fetch,
    });

    const work = fx.worker.scheduled(fx.event, UP_ENV);
    await vi.advanceTimersByTimeAsync(35_000);
    await work;

    expect(upCalls).toBe(2);
    expect(
      fx
        .contents()
        .map((c) => c.check)
        .sort(),
    ).toEqual(["/events", "/join"]);
    const eventsSpan = fx.spanLines
      .map((l) => JSON.parse(l))
      .find((s) => s.operation === "probe:/events");
    expect(eventsSpan?.result).toBe("timeout");

    stalledUp.reject(new Error(SECRET_LEAK));
    stalledEvents.resolve(new Response("late", { status: 200 }));
    await Promise.resolve();
  });
});

describe("webhook delivery settlement and cleanup", () => {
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
    try {
      const fx = makeTailFixture({
        nowStart: T0,
        fetch: vi.fn(async (target: string, init?: RequestInit) => {
          if (init?.method === "POST") return mockResponse(status, {}, cancel).response;
          const path = new URL(target).pathname;
          if (path === "/up")
            return new Response(null, { status: 200, headers: { "x-two-origin": "two-web-next" } });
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
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("expires never-settling webhook sends, frees mute, and swallows late rejections without leaking secrets", async () => {
    vi.useFakeTimers();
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

    const work1 = fx.worker.scheduled(fx.event, UP_ENV);
    await vi.advanceTimersByTimeAsync(10_000);
    await work1;
    expect(fx.receipts()[0]).toMatchObject({ delivery: "ops.alert.delivery_failed" });

    stalledPost.reject(new Error(SECRET_LEAK));
    await Promise.resolve();

    await fx.worker.scheduled(fx.event, UP_ENV);
    expect(fx.receipts()[1]).toMatchObject({ delivery: "ops.alert.delivered" });
  });

  it("extracts valid commit and UUID version_id from /up body and omits non-string or invalid fields", () => {
    expect(
      upAttributionFromBody(
        JSON.stringify({ revision: { commit: SHA_A, version_id: VERSION_ID } }),
      ),
    ).toEqual({ build_sha: SHA_A, version_id: VERSION_ID });
    expect(
      upAttributionFromBody(JSON.stringify({ revision: { commit: SHA_A, version_id: 12345 } })),
    ).toEqual({ build_sha: SHA_A });
    expect(upAttributionFromBody(JSON.stringify({ revision: { commit: "bad" } }))).toEqual({});
    expect(upAttributionFromBody("not-json")).toEqual({});
  });
});
