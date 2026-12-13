import { describe, expect, it, vi } from "vitest";
import { ALERT_WINDOW_MS, AlertRateLimit, alertRequestError } from "../src/alerts";
import { DeliveryMute, MUTE_MS, createTailWorker } from "../tail/worker";

const t0 = Date.parse("2026-10-01T00:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const YEAR_MS = 365 * DAY_MS;

const requestAlert = {
  level: "critical",
  event: "error.alert",
  fingerprint: "TypeError@/join",
  route: "/join",
};
const queueAlert = {
  level: "critical",
  event: "queue.failing",
  job: "CallInternalAction",
  attempts: 6,
};

const trace = (lines: unknown[], sourceAt: number) => ({
  scriptName: "two-web-next",
  logs: [
    {
      message: lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))),
      timestamp: sourceAt,
      level: "error",
    },
  ],
});

const secret = "https://discord.com/api/webhooks/123456789/test-only-token";
const env = { OPS_ALERT_WEBHOOK_URL: secret };

function fixture(status = 200) {
  let now = t0;
  const send = vi.fn(async () => new Response(null, { status }));
  const sink = vi.fn();
  const worker = createTailWorker({
    fetch: send as unknown as typeof fetch,
    sink,
    mute: new DeliveryMute(() => now),
    now: () => now,
  });
  return {
    worker,
    send,
    sink,
    setNow: (at: number) => {
      now = at;
    },
  };
}

describe("far-future trace timestamps cannot stretch the mute (RED before the clamp)", () => {
  it("a year-ahead page mutes for at most one window of local time, and its payload keeps the source timestamp", async () => {
    const { worker, send, sink, setNow } = fixture();
    const future = t0 + YEAR_MS;
    await worker.tail([trace([requestAlert], future)], env);
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sink.mock.calls[0]![0])).toMatchObject({
      timestamp: new Date(future).toISOString(),
      delivery: "ops.alert.delivered",
    });

    setNow(t0 + MUTE_MS - 1);
    await worker.tail([trace([requestAlert], t0 + MUTE_MS - 1)], env);
    expect(send).toHaveBeenCalledTimes(1);

    setNow(t0 + 2 * MUTE_MS);
    await worker.tail([trace([requestAlert], t0 + 2 * MUTE_MS)], env);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("a far-future duplicate cannot break an active legitimate mute or poison its expiry", async () => {
    const { worker, send, setNow } = fixture();
    await worker.tail([trace([requestAlert], t0)], env);
    expect(send).toHaveBeenCalledTimes(1);

    setNow(t0 + 1000);
    await worker.tail([trace([requestAlert], t0 + YEAR_MS)], env);
    expect(send).toHaveBeenCalledTimes(1);

    setNow(t0 + 2 * MUTE_MS);
    await worker.tail([trace([requestAlert], t0 + 2 * MUTE_MS)], env);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("repeated far-apart future timestamps arriving seconds apart locally page only once per window", async () => {
    const { worker, send, setNow } = fixture();
    await worker.tail([trace([requestAlert], t0 + DAY_MS)], env);
    setNow(t0 + 1000);
    await worker.tail([trace([requestAlert], t0 + 30 * DAY_MS)], env);
    setNow(t0 + 2000);
    await worker.tail([trace([requestAlert], t0 + YEAR_MS)], env);
    expect(send).toHaveBeenCalledTimes(1);

    setNow(t0 + 2 * MUTE_MS);
    await worker.tail([trace([requestAlert], t0 + 2 * MUTE_MS)], env);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("sustained red keeps paging once per window after a future-stamped trace", async () => {
    const { worker, send, setNow } = fixture();
    await worker.tail([trace([requestAlert], t0 + YEAR_MS)], env);
    expect(send).toHaveBeenCalledTimes(1);

    setNow(t0 + 2 * MUTE_MS);
    await worker.tail([trace([requestAlert], t0 + 2 * MUTE_MS)], env);
    expect(send).toHaveBeenCalledTimes(2);

    setNow(t0 + 3 * MUTE_MS - 1);
    await worker.tail([trace([requestAlert], t0 + 3 * MUTE_MS - 1)], env);
    expect(send).toHaveBeenCalledTimes(2);

    setNow(t0 + 4 * MUTE_MS);
    await worker.tail([trace([requestAlert], t0 + 4 * MUTE_MS)], env);
    expect(send).toHaveBeenCalledTimes(3);
  });
});

describe("mute behavior the clamp must not change (positive controls)", () => {
  it("on-time duplicates keep source-time window semantics: MUTE_MS - 1 of source time stays muted, exactly MUTE_MS pages", async () => {
    const { worker, send, setNow } = fixture();
    await worker.tail([trace([requestAlert], t0)], env);
    expect(send).toHaveBeenCalledTimes(1);

    setNow(t0 + 10 * MUTE_MS);
    await worker.tail([trace([requestAlert], t0 + MUTE_MS - 1)], env);
    expect(send).toHaveBeenCalledTimes(1);

    await worker.tail([trace([requestAlert], t0 + MUTE_MS)], env);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("far-past timestamps keep source-time spacing: the clamp bounds only the future", async () => {
    const { worker, send, setNow } = fixture();
    const past = t0 - DAY_MS;
    await worker.tail([trace([requestAlert], past)], env);
    expect(send).toHaveBeenCalledTimes(1);

    setNow(t0 + DAY_MS);
    await worker.tail([trace([requestAlert], past + MUTE_MS - 1)], env);
    expect(send).toHaveBeenCalledTimes(1);

    await worker.tail([trace([requestAlert], past + MUTE_MS)], env);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("a small future skew behaves like on-time: muted inside the window, paging after it", async () => {
    const { worker, send, setNow } = fixture();
    await worker.tail([trace([requestAlert], t0 + 120_000)], env);
    expect(send).toHaveBeenCalledTimes(1);

    setNow(t0 + 60_000);
    await worker.tail([trace([requestAlert], t0 + 60_000)], env);
    expect(send).toHaveBeenCalledTimes(1);

    setNow(t0 + 2 * MUTE_MS);
    await worker.tail([trace([requestAlert], t0 + 2 * MUTE_MS)], env);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("a failed delivery of a future-stamped alert starts no cooldown: the on-time retry is attempted", async () => {
    const { worker, send, sink, setNow } = fixture(429);
    await worker.tail([trace([requestAlert], t0 + YEAR_MS)], env);
    setNow(t0 + 1000);
    await worker.tail([trace([requestAlert], t0 + 1000)], env);
    expect(send).toHaveBeenCalledTimes(2);
    expect(
      sink.mock.calls.every(([line]) => JSON.parse(line).delivery === "ops.alert.delivery_failed"),
    ).toBe(true);
  });

  it("pending-attempt fencing still holds: a future-stamped duplicate cannot start a second in-flight delivery", async () => {
    let now = t0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const send = vi.fn(async () => {
      await gate;
      return new Response(null, { status: 200 });
    });
    const worker = createTailWorker({
      fetch: send as unknown as typeof fetch,
      sink: vi.fn(),
      mute: new DeliveryMute(() => now),
      now: () => now,
    });

    const first = worker.tail([trace([requestAlert], t0)], env);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));

    now = t0 + 1000;
    await worker.tail([trace([requestAlert], t0 + YEAR_MS)], env);
    expect(send).toHaveBeenCalledTimes(1);

    release();
    await first;

    await worker.tail([trace([requestAlert], t0 + 2000)], env);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("absent or non-finite trace timestamps page nothing and mute nothing", async () => {
    const { worker, send, sink } = fixture();
    await worker.tail([trace([requestAlert], Number.NaN)], env);
    await worker.tail(
      [
        {
          scriptName: "two-web-next",
          logs: [{ message: [JSON.stringify(requestAlert)], level: "error" }],
        },
      ] as never,
      env,
    );
    expect(send).not.toHaveBeenCalled();
    expect(sink).not.toHaveBeenCalled();

    await worker.tail([trace([requestAlert], t0)], env);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("a future-stamped page for one fingerprint does not mute another fingerprint", async () => {
    const { worker, send, setNow } = fixture();
    await worker.tail([trace([requestAlert], t0 + YEAR_MS)], env);
    setNow(t0 + 1000);
    await worker.tail([trace([queueAlert], t0 + 1000)], env);
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe("small source-ahead skew keeps source-time coordination", () => {
  it("a boundary re-emit pages when the Tail clock runs seconds behind the source with varying latency", async () => {
    let sourceTime = t0;
    let tailTime = t0 - 1000;
    const limiter = new AlertRateLimit(ALERT_WINDOW_MS, () => sourceTime);
    const send = vi.fn(async () => new Response(null, { status: 200 }));
    const worker = createTailWorker({
      fetch: send as unknown as typeof fetch,
      sink: vi.fn(),
      mute: new DeliveryMute(() => tailTime),
      now: () => tailTime,
    });
    const emit = async (tailOffset: number) => {
      const lines: string[] = [];
      const emitted = alertRequestError(
        new TypeError("private"),
        { method: "POST", route: "/join" },
        { limiter, sink: (line) => void lines.push(line) },
      );
      tailTime = sourceTime + tailOffset;
      if (emitted) await worker.tail([trace(lines, sourceTime)], env);
      return emitted;
    };

    expect(await emit(-1000)).toBe(true);
    expect(send).toHaveBeenCalledOnce();

    sourceTime += ALERT_WINDOW_MS;
    expect(await emit(-2500)).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
