import { HTTPException } from "hono/http-exception";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { announcementStore } from "./helpers/announcement-store";
import {
  ALERT_WINDOW_MS,
  AlertRateLimit,
  alertQueueFailing,
  alertRequestError,
  exceptionClass,
  fingerprintOf,
  shouldReport,
} from "../src/alerts";
import { registerErrorHandlers } from "../src/errors";
import { sanitizeExceptionClass } from "../src/exception-class";
import { MemberReadRefused } from "../src/member-reads";
import { consume } from "../src/jobs/consumer";
import { CALL_INTERNAL_ACTION, SYNC_EVENT } from "../src/jobs/constants";
import { BotTerminalError } from "../src/jobs/types";
import type { BotClient, EventStore, QueueLedger, UniqueLock } from "../src/jobs/types";

class BoomError extends Error {}

afterEach(() => vi.restoreAllMocks());

describe("exceptionClass", () => {
  it("names plain errors and non-errors as before", () => {
    expect(exceptionClass(new BoomError("x"))).toBe("BoomError");
    expect(exceptionClass(new TypeError("x"))).toBe("TypeError");
    expect(exceptionClass("string")).toBe("string");
    expect(exceptionClass(null)).toBe("object");
    expect(exceptionClass(undefined)).toBe("undefined");
  });

  it("de-newlines and bounds a hostile class name so it cannot forge log lines", () => {
    class ForgedError extends Error {}
    Object.defineProperty(ForgedError, "name", {
      value: `Forged\r\n{"level":"critical"}${"x".repeat(200)}`,
    });
    const cls = exceptionClass(new ForgedError());
    expect(cls).not.toContain("\n");
    expect(cls).not.toContain("\r");
    expect(cls.startsWith('Forged_{"level":"critical"}')).toBe(true);
    expect(cls.length).toBe(100);
    expect(fingerprintOf(new ForgedError(), "/join")).toBe(`${cls}@/join`);
  });

  it("bounds class names at exactly 100 characters and never returns empty", () => {
    const named = (name: string) => {
      class NamedError extends Error {}
      Object.defineProperty(NamedError, "name", { value: name });
      return new NamedError();
    };
    // An empty class name falls back to the instance name, so the result
    // is still a non-empty, safe class label.
    expect(exceptionClass(named(""))).toBe("Error");
    const atLimit = "E".repeat(100);
    expect(exceptionClass(named(atLimit))).toBe(atLimit);
    expect(exceptionClass(named(`${atLimit}X`))).toBe(atLimit);
  });

  it("sanitizeExceptionClass degrades empty and non-string raw names to unknown", () => {
    expect(sanitizeExceptionClass("")).toBe("unknown");
    expect(sanitizeExceptionClass(42)).toBe("unknown");
    expect(sanitizeExceptionClass("Boom\r\nError")).toBe("Boom_Error");
  });

  it("degrades a non-string class name to unknown instead of throwing", () => {
    class OddError extends Error {}
    Object.defineProperty(OddError, "name", { value: 42 });
    expect(exceptionClass(new OddError())).toBe("unknown");
  });
});

describe("dont-report list", () => {
  it("stays silent for 404/403/429 and validation, reports 5xx and plain errors", () => {
    expect(shouldReport(new HTTPException(404))).toBe(false);
    expect(shouldReport(new HTTPException(403))).toBe(false);
    expect(shouldReport(new HTTPException(429))).toBe(false);
    expect(shouldReport(Object.assign(new Error("invalid"), { name: "ZodError" }))).toBe(false);
    expect(shouldReport(new HTTPException(502))).toBe(true);
    expect(shouldReport(new BoomError("x"))).toBe(true);
    expect(shouldReport(new MemberReadRefused())).toBe(true);
    expect(shouldReport("string")).toBe(true);
  });
});

describe("rate limit", () => {
  it("one line per fingerprint per 5 minutes, independent across fingerprints", () => {
    let t = 1_000;
    const rl = new AlertRateLimit(ALERT_WINDOW_MS, () => t);
    const lines: string[] = [];
    const sink = (l: string) => void lines.push(l);
    const req = { method: "GET", route: "/a" };
    expect(alertRequestError(new BoomError("x"), req, { limiter: rl, sink })).toBe(true);
    expect(alertRequestError(new BoomError("y"), req, { limiter: rl, sink })).toBe(false);
    expect(
      alertRequestError(new BoomError("y"), { method: "GET", route: "/b" }, { limiter: rl, sink }),
    ).toBe(true);
    t += ALERT_WINDOW_MS - 1;
    expect(alertRequestError(new BoomError("z"), req, { limiter: rl, sink })).toBe(false);
    t += 1;
    expect(alertRequestError(new BoomError("z"), req, { limiter: rl, sink })).toBe(true);
    expect(lines).toHaveLength(3);
  });

  it("emits one single-line JSON critical with the class@route fingerprint and no message", () => {
    const lines: string[] = [];
    alertRequestError(
      new BoomError("secret INSERT values"),
      { method: "POST", route: "/join" },
      {
        limiter: new AlertRateLimit(),
        sink: (l) => void lines.push(l),
      },
    );
    expect(lines[0]).not.toContain("\n");
    expect(lines[0]).not.toContain("secret");
    expect(JSON.parse(lines[0]!)).toEqual({
      level: "critical",
      event: "error.alert",
      fingerprint: "BoomError@/join",
      exception: "BoomError",
      error_class: "BoomError",
      method: "POST",
      route: "/join",
      request_id: null,
      status: null,
      duration_ms: null,
      worker_version_id: null,
      build_sha: null,
      release: null,
    });
    expect(fingerprintOf(new BoomError(), "/join")).toBe("BoomError@/join");
  });

  it("includes a safe request ID without making it part of the fingerprint", () => {
    const lines: string[] = [];
    const opts = { limiter: new AlertRateLimit(), sink: (line: string) => void lines.push(line) };
    const req = { method: "POST", route: "/join", requestId: "0123456789abcdef-LHR" };
    expect(alertRequestError(new BoomError(), req, opts)).toBe(true);
    expect(
      alertRequestError(new BoomError(), { ...req, requestId: "fedcba9876543210-LHR" }, opts),
    ).toBe(false);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      request_id: req.requestId,
      fingerprint: "BoomError@/join",
    });
    alertRequestError(
      new BoomError(),
      { ...req, route: "/other", requestId: "bearer-secret" },
      opts,
    );
    expect(lines[1]).not.toContain("bearer-secret");
    expect(JSON.parse(lines[1]!)).not.toHaveProperty("request_id");
  });

  it("stays bounded", () => {
    const rl = new AlertRateLimit(ALERT_WINDOW_MS, () => 1);
    for (let i = 0; i < 2000; i++) rl.allow(`f${i}`);
    expect((rl as unknown as { last: Map<string, number> }).last.size).toBeLessThanOrEqual(500);
  });
});

describe("app wiring", () => {
  it("a throwing route alerts once; a 404 and an HTTPException(403) do not", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const app = new Hono();
    registerErrorHandlers(app as never);
    app.get("/wiring-boom", () => {
      throw new BoomError("nope");
    });
    app.get("/wiring-forbidden", () => {
      throw new HTTPException(403);
    });
    const alerts = () =>
      err.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('"error.alert"'));

    expect((await app.request("/wiring-boom")).status).toBe(500);
    expect((await app.request("/wiring-boom")).status).toBe(500);
    await app.request("/wiring-forbidden");
    await app.request("/missing");
    expect(alerts()).toHaveLength(1);
    expect(JSON.parse(alerts()[0]!).fingerprint).toBe("BoomError@/wiring-boom");
  });
});

describe("queue.failing", () => {
  const lock: UniqueLock = { acquire: async () => "test-lease", release: async () => {} };
  const events = {} as EventStore;
  const ledger = {
    released: async () => {},
    dequeued: async () => {},
    failed: async () => {},
  } as unknown as QueueLedger;
  const msg = (body: unknown, attempts: number, timestamp = new Date()) => ({
    body,
    attempts,
    timestamp,
    ack() {},
    retry() {},
  });
  const ann = {
    kind: "announcement",
    idempotencyKey: "94e5ec13-81e8-4d24-8841-19489bda1b15",
    action: { channelKey: "c", body: "b" },
  };
  const failingLines = (spy: { mock: { calls: unknown[][] } }): Record<string, unknown>[] =>
    spy.mock.calls
      .map((c) => String(c[0]))
      .filter((l: string) => l.includes('"queue.failing"'))
      .map((l: string) => JSON.parse(l));

  it("logs connection/queue/job/attempts/exception on a terminal failure", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    // Class-only (TOG-11627): the terminal message can carry secrets, so the
    // alert carries the error class, never its text.
    const bot = {
      postAnnouncement: async () => {
        throw new BotTerminalError("missing secret");
      },
    } as unknown as BotClient;
    const deps = { bot, events, lock, ledger, announcementReconciliation: announcementStore(2) };
    await consume({ messages: [msg(ann, 2)] }, deps);
    expect(failingLines(spy)).toEqual([
      {
        level: "critical",
        event: "queue.failing",
        connection: "cloudflare-queues",
        queue: "two-internal-action",
        job: "CallInternalAction",
        attempts: 2,
        exception: "BotTerminalError",
        error_class: "BotTerminalError",
        request_id: null,
        route: "CallInternalAction",
        status: "failed",
        duration_ms: expect.any(Number),
        worker_version_id: null,
        build_sha: null,
        release: null,
      },
    ]);
  });

  it("a redeliverable throw alerts only on the final attempt", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const bot = {
      postAnnouncement: async () => {
        throw new TypeError("boom");
      },
    } as unknown as BotClient;
    const timestamp = new Date();
    const penultimate = CALL_INTERNAL_ACTION.tries - 1;
    const last = CALL_INTERNAL_ACTION.tries;
    const deps = {
      bot,
      events,
      lock,
      ledger,
      announcementReconciliation: announcementStore(penultimate),
    };
    await consume({ messages: [msg(ann, penultimate, timestamp)] }, deps);
    expect(failingLines(spy)).toHaveLength(0);
    const finalDeps = { ...deps, announcementReconciliation: announcementStore(last) };
    await consume({ messages: [msg(ann, last, timestamp)] }, finalDeps);
    expect(failingLines(spy)).toMatchObject([
      { attempts: CALL_INTERNAL_ACTION.tries, exception: "TypeError" },
    ]);
  });

  it("sync-event failures name the sync queue and job", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const boom = () => {
      throw new TypeError("x");
    };
    const store = { prepareSync: boom, failSync: async () => {} } as unknown as EventStore;
    await consume(
      {
        messages: [
          msg({ kind: "sync-event", eventKey: "e1", idempotencyKey: "k" }, SYNC_EVENT.tries),
        ],
      },
      { bot: {} as BotClient, events: store, lock, ledger },
    );
    expect(failingLines(spy)).toMatchObject([
      { queue: "two-sync-event", job: "SyncEventToDiscord" },
    ]);
  });

  it("alertQueueFailing writes one JSON line", () => {
    const lines: string[] = [];
    alertQueueFailing(
      { connection: "c", queue: "q", job: "J", attempts: 1, exception: "e" },
      (l) => void lines.push(l),
    );
    expect(lines).toHaveLength(1);
  });
});
