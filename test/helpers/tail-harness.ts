import { vi } from "vitest";
import {
  AlertAggregator,
  AggregateTracker,
  DeliveryMute,
  HealthTracker,
  createTailWorker,
  type TailEnv,
  type TraceBatch,
} from "../../tail/worker";

export const T0 = Date.parse("2026-10-01T00:00:00Z");
export const BUCKET_MS = 30_000;
export const MAIN_SCRIPT = "two-web-next";
export const JOBS_SCRIPT = "two-web-jobs";
export const SHA_A = "0123456789abcdef0123456789abcdef01234567";
export const SHA_B = "fedcba9876543210fedcba9876543210fedcba98";
export const VERSION_ID = "81da0f67-1e2c-4b6e-9a53-0c7c1d2e3f40";
export const WEBHOOK_URL = "https://discord.com/api/webhooks/123456789/test-only-token";
export const UPTIME_URL = "https://next.togetherweown.com/up";
export const BASE_ENV: TailEnv = { OPS_ALERT_WEBHOOK_URL: WEBHOOK_URL };
export const UP_ENV: TailEnv = { OPS_ALERT_WEBHOOK_URL: WEBHOOK_URL, UPTIME_URL };

export type Deferred<T = void> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
};

export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export const upBody = (revision: unknown): string =>
  JSON.stringify({
    status: "healthy",
    db: "ok",
    pending_migrations: 0,
    queue: { status: "healthy", pending: 0 },
    revision,
  });

export const markedBody = (commit: unknown = SHA_A, version: unknown = VERSION_ID): string =>
  upBody({ version_id: version, commit });

export const errBatch = (
  at: number,
  n: number,
  buildSha?: string,
  script = MAIN_SCRIPT,
): TraceBatch => ({
  script,
  at,
  requests: n,
  errors: n,
  crashes: 0,
  ...(buildSha !== undefined ? { buildSha } : {}),
});

export const okBatch = (
  at: number,
  n: number,
  buildSha?: string,
  script = MAIN_SCRIPT,
): TraceBatch => ({
  script,
  at,
  requests: n,
  errors: 0,
  crashes: 0,
  ...(buildSha !== undefined ? { buildSha } : {}),
});

export const crashBatch = (
  at: number,
  n: number,
  buildSha?: string,
  script = MAIN_SCRIPT,
): TraceBatch => ({
  script,
  at,
  requests: 0,
  errors: 0,
  crashes: n,
  ...(buildSha !== undefined ? { buildSha } : {}),
});

export const fetchTrace = (
  status: number,
  at = T0,
  scriptName = MAIN_SCRIPT,
  tag: string | undefined = SHA_A,
  logs: { level: string; message: unknown[]; timestamp: number }[] = [],
) => ({
  scriptName,
  ...(tag !== undefined ? { scriptVersion: { tag } } : {}),
  outcome: "ok",
  exceptions: [],
  eventTimestamp: at,
  event: {
    request: { method: "GET", url: "https://example.test/private?token=never-send" },
    response: { status },
  },
  logs,
});

export const crashTrace = (at = T0, scriptName = MAIN_SCRIPT, tag: string | undefined = SHA_A) => ({
  scriptName,
  ...(tag !== undefined ? { scriptVersion: { tag } } : {}),
  outcome: "exception",
  exceptions: [{ name: "BoomError", message: "password=never-send", timestamp: at }],
  eventTimestamp: at,
  event: { queue: "private-queue", batchSize: 1 },
  logs: [],
});

export const killedFetchTrace = (outcome: string, at = T0) => ({
  scriptName: MAIN_SCRIPT,
  scriptVersion: { tag: SHA_A },
  outcome,
  eventTimestamp: at,
  event: { request: { method: "GET", url: "https://example.test/private?token=never-send" } },
  logs: [],
});

export function makeStorage(initial: Record<string, unknown> = {}) {
  const store = new Map<string, unknown>(Object.entries(initial));
  return {
    store,
    storage: {
      get: vi.fn(async (key: string) => structuredClone(store.get(key))),
      put: vi.fn(async (key: string, value: unknown) => {
        store.set(key, structuredClone(value));
      }),
    },
  };
}

export function makeAggregatorNamespace(
  handler: (request: Request) => Promise<Response>,
): DurableObjectNamespace {
  const stub = {
    fetch: (input: RequestInfo | URL, init?: RequestInit) =>
      handler(input instanceof Request ? input : new Request(input, init)),
  };
  return {
    idFromName: () => ({ toString: () => "alerts" }),
    get: () => stub,
  } as unknown as DurableObjectNamespace;
}

export function makeDurableAggregator(initial: Record<string, unknown> = {}) {
  const backing = makeStorage(initial);
  const instance = () =>
    new AlertAggregator({ storage: backing.storage } as unknown as DurableObjectState);
  let active = instance();
  const namespace = makeAggregatorNamespace((req) => active.fetch(req));
  return {
    ...backing,
    get current() {
      return active;
    },
    restart() {
      active = instance();
      return active;
    },
    namespace,
    post: (path: string, body?: unknown, method = "POST") =>
      active.fetch(
        new Request(`https://aggregator.invalid${path}`, {
          method,
          ...(method !== "GET" && method !== "HEAD"
            ? {
                headers: { "content-type": "application/json" },
                body: typeof body === "string" ? body : JSON.stringify(body),
              }
            : {}),
        }),
      ),
  };
}

export function makeTailFixture(
  opts: {
    nowStart?: number;
    fetch?: typeof fetch;
    tracker?: AggregateTracker;
    health?: HealthTracker;
    mute?: DeliveryMute;
  } = {},
) {
  let now = opts.nowStart ?? T0;
  const sleeps: number[] = [];
  const sinkLines: string[] = [];
  const spanLines: string[] = [];
  const send =
    opts.fetch ??
    (vi.fn(async () => new Response(null, { status: 200 })) as unknown as typeof fetch);
  const tracker = opts.tracker ?? new AggregateTracker(() => now);
  const health = opts.health ?? new HealthTracker(() => now);
  const mute = opts.mute ?? new DeliveryMute(() => now);
  const worker = createTailWorker({
    fetch: send,
    sink: (line) => sinkLines.push(line),
    spanSink: (line) => spanLines.push(line),
    mute,
    tracker,
    health,
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  const event = { cron: "* * * * *", scheduledTime: now, noRetry() {} };
  const posts = () =>
    ((send as unknown as ReturnType<typeof vi.fn>).mock?.calls ?? []).filter(
      (call) => (call[1] as RequestInit | undefined)?.method === "POST",
    ) as [string, RequestInit][];
  const contents = () =>
    posts().map(([, init]) => JSON.parse(JSON.parse(init.body as string).content as string));
  const receipts = () => sinkLines.map((line) => JSON.parse(line));
  return {
    worker,
    send,
    tracker,
    health,
    mute,
    sleeps,
    sinkLines,
    spanLines,
    event,
    posts,
    contents,
    receipts,
    now: () => now,
    advance(ms: number) {
      now += ms;
      event.scheduledTime += ms;
    },
    setNow(next: number) {
      now = next;
      event.scheduledTime = next;
    },
  };
}
