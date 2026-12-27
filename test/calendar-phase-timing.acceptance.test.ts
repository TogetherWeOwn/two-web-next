import { siteApp } from "./helpers/site-app";
import { cookieFor, env, MEMBER } from "./helpers/member-data";
import { createMemorySessionStore } from "../src/sessions";
import { loadCalendarPageModel, resolveCalendarInput } from "../src/events/page-models.server";
import * as alerts from "../src/alerts";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import * as adminDb from "../src/admin/db";
import type { Db } from "../src/db/index";
import type { Env } from "../src/env";
import { __resetAnonEventCacheForTests } from "../src/events/anon-cache";
import type { DiscordEventsSource } from "../src/events/discord-transients";
import * as reads from "../src/events/reads";
import * as shared from "../src/events/routes-shared";
import * as requestLogging from "../src/request-log";
import { __resetReleaseForTests } from "../src/release-tag";

const PHASES = [
  "public_read_guard",
  "calendar_model",
  "canonical_read",
  "discord_snapshot",
  "discord_dedupe",
  "render_cache",
] as const;
type Phase = (typeof PHASES)[number];
type Times = Partial<Record<Phase, number>>;
type Recorder = {
  measure<T>(name: string, work: () => T | Promise<T>): Promise<T>;
  snapshot(): Times;
};

function recorder(now: () => number): Recorder {
  const create = Reflect.get(requestLogging, "createCalendarPhaseRecorder");
  expect(create, "missing injectable calendar phase recorder").toBeTypeOf("function");
  return create(now) as Recorder;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function bounded(value: unknown) {
  expect(value).toBeTypeOf("object");
  expect(value).not.toBeNull();
  for (const [key, elapsed] of Object.entries(value as object)) {
    expect(PHASES).toContain(key);
    expect(typeof elapsed).toBe("number");
    expect(Number.isFinite(elapsed)).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(0);
  }
  expect(Object.keys(value as object).length).toBeLessThanOrEqual(6);
}

describe("calendar phase recorder contract", () => {
  it("has no observed phases until work runs; an observed zero is not an absent phase", async () => {
    const r = recorder(() => 10);
    expect(r.snapshot()).toEqual({});
    const result = { unchanged: true };
    expect(await r.measure("public_read_guard", () => result)).toBe(result);
    expect(r.snapshot()).toEqual({ public_read_guard: 0 });
  });

  it("measures overlapping branches independently, not a sum masquerading as model total", async () => {
    let now = 0;
    const r = recorder(() => now);
    const canonical = deferred<void>();
    const discord = deferred<void>();
    const model = r.measure("calendar_model", () =>
      Promise.all([
        r.measure("canonical_read", () => canonical.promise),
        r.measure("discord_snapshot", () => discord.promise),
      ]),
    );
    now = 12;
    canonical.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    now = 25;
    discord.resolve();
    await model;
    expect(r.snapshot()).toEqual({ calendar_model: 25, canonical_read: 12, discord_snapshot: 25 });
    bounded(r.snapshot());
  });

  it("uses the injected monotonic clock even when civil time jumps backwards", async () => {
    let now = 100;
    const r = recorder(() => now);
    vi.spyOn(Date, "now").mockReturnValueOnce(9_000_000).mockReturnValue(1);
    await r.measure("render_cache", () => {
      now = 107;
    });
    expect(r.snapshot()).toEqual({ render_cache: 7 });
  });

  it.each(["private-query", "sql", "member_id", "__proto__", "constructor", "request_id"])(
    "does not publish arbitrary label %s or suppress its work",
    async (label) => {
      const r = recorder(() => 1);
      let calls = 0;
      expect(await r.measure(label, () => ++calls)).toBe(1);
      expect(calls).toBe(1);
      expect(r.snapshot()).toEqual({});
    },
  );

  it.each(["start", "end"])(
    "a throwing %s clock does not change work or its return value",
    async (at) => {
      let calls = 0;
      const r = recorder(() => {
        calls++;
        if (calls === (at === "start" ? 1 : 2)) throw new Error("private-clock-detail");
        return 4;
      });
      let ran = 0;
      const value = { unchanged: true };
      expect(
        await r.measure("canonical_read", () => {
          ran++;
          return value;
        }),
      ).toBe(value);
      expect(ran).toBe(1);
      bounded(r.snapshot());
    },
  );

  it.each([NaN, Infinity, -Infinity, -5])(
    "never emits invalid elapsed time from an end reading of %s",
    async (end) => {
      let now = 0;
      const r = recorder(() => now);
      expect(
        await r.measure("discord_snapshot", () => {
          now = end;
          return "same result";
        }),
      ).toBe("same result");
      bounded(r.snapshot());
    },
  );

  it.each(["sync", "async"])(
    "records a rejecting %s phase without replacing its original error",
    async (kind) => {
      let now = 0;
      const r = recorder(() => now);
      const original = new RangeError("private-SQL-and-query-detail");
      const work = () => {
        now = 8;
        if (kind === "sync") throw original;
        return Promise.reject(original);
      };
      await expect(r.measure("discord_dedupe", work)).rejects.toBe(original);
      expect(r.snapshot()).toEqual({ discord_dedupe: 8 });
      expect(JSON.stringify(r.snapshot())).not.toContain(original.message);
    },
  );

  it.each([NaN, Infinity, -Infinity])(
    "does not let an invalid start reading of %s break successful work",
    async (start) => {
      let now = start;
      const r = recorder(() => now);
      expect(
        await r.measure("calendar_model", () => {
          now = 20;
          return "success";
        }),
      ).toBe("success");
      bounded(r.snapshot());
    },
  );

  it("preserves a work rejection even when reading its elapsed time also throws", async () => {
    const original = new Error("original-work-error");
    const r = recorder(() => {
      throw new Error("clock-error");
    });
    await expect(
      r.measure("public_read_guard", () => {
        throw original;
      }),
    ).rejects.toBe(original);
    bounded(r.snapshot());
  });

  it("keeps recorders and returned snapshots independent", async () => {
    let now = 0;
    const a = recorder(() => now);
    const b = recorder(() => now);
    await a.measure("public_read_guard", () => {
      now = 3;
    });
    const published = a.snapshot();
    published.public_read_guard = 999;
    await b.measure("render_cache", () => {
      now = 8;
    });
    expect(a.snapshot()).toEqual({ public_read_guard: 3 });
    expect(b.snapshot()).toEqual({ render_cache: 5 });
  });
});

const STAGING = "https://next.togetherweown.com";
const RELEASE = "0123456789abcdef0123456789abcdef01234567";
const RAY_A = "0123456789abcdef-DFW";
const RAY_B = "fedcba9876543210-DFW";
type Step = "guard" | "games" | "upcoming" | "past" | "discord" | "dedupe" | "settle";
function gate() {
  const entered = deferred<void>();
  const released = deferred<void>();
  return { entered, released };
}
type Scenario = {
  db: Db;
  source: DiscordEventsSource;
  bindings: Env & { ADMIN_DB: Db; DISCORD_EVENTS: DiscordEventsSource };
  steps: string[];
  holds: Partial<Record<Step, ReturnType<typeof gate>>>;
  rejection?: { at: Step; error: Error };
  limited: boolean;
};
let now = 0;
let scenarios: Map<Db, Scenario>;
let log: MockInstance<typeof console.log>;
let requests: Promise<Response>[];

async function step(s: Scenario, name: Step) {
  s.steps.push(name);
  const hold = s.holds[name];
  if (hold) {
    hold.entered.resolve();
    await hold.released.promise;
  }
  if (s.rejection?.at === name) throw s.rejection.error;
}
function scenario(appUrl = STAGING): Scenario {
  const db = {} as Db;
  const s: Scenario = {
    db,
    source: {
      upcoming: async () => {
        await step(s, "discord");
        return [];
      },
      lastReadFailed: () => false,
    },
    bindings: {} as Scenario["bindings"],
    steps: [],
    holds: {},
    limited: false,
  };
  s.bindings = {
    ...env,
    APP_URL: appUrl,
    CF_VERSION_METADATA: { tag: RELEASE },
    ADMIN_DB: db,
    DISCORD_EVENTS: s.source,
  };
  scenarios.set(db, s);
  return s;
}
function hold(s: Scenario, name: Step) {
  const g = gate();
  s.holds[name] = g;
  return g;
}
function forDb(db: Db): Scenario {
  const s = scenarios.get(db);
  if (!s) throw new Error("unexpected database: acceptance must stay fixture-only");
  return s;
}
function forEnv(env: Env): Scenario {
  return forDb((env as Scenario["bindings"]).ADMIN_DB);
}
function get(s: Scenario, path = "/events", ray = RAY_A, init: RequestInit = {}) {
  const pending = siteApp.request(
    path,
    {
      ...init,
      headers: { "cf-ray": ray, ...init.headers },
    },
    s.bindings,
  );
  requests.push(pending);
  return pending;
}
function entries() {
  return log.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
}
function requestEntry(ray = RAY_A) {
  const matching = entries().filter(
    (entry) => entry.event === "http.request" && entry.request_id === ray,
  );
  expect(matching).toHaveLength(1);
  return matching[0]!;
}
function finalEntry(ray: string, duration: number, status = 200) {
  const entry = requestEntry(ray);
  expect(entry).toEqual({
    event: "http.request",
    request_id: ray,
    method: "GET",
    route: "/events",
    status,
    duration_ms: duration,
    colo: null,
    error_class: status >= 400 ? `HTTP_${status}` : null,
    build_sha: RELEASE,
    release: RELEASE,
  });
}

beforeEach(() => {
  now = 0;
  scenarios = new Map();
  requests = [];
  __resetAnonEventCacheForTests();
  __resetReleaseForTests();
  log = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("acceptance attempted real HTTP");
    }),
  );
  vi.spyOn(adminDb, "dbFor").mockImplementation(async (c) => {
    const s = forEnv(c.env);
    s.steps.push("db");
    return s.db;
  });
  vi.spyOn(shared, "fetchPublicReadGuard").mockImplementation(async (_request, bindings) => {
    const s = forEnv(bindings);
    await step(s, "guard");
    return s.limited
      ? new Response("fixture throttled", {
          status: 429,
          headers: {
            "cache-control": "no-store, private",
            "retry-after": "60",
          },
        })
      : null;
  });
  vi.spyOn(reads, "listPublishedGames").mockImplementation(async (db) => {
    await step(forDb(db), "games");
    return [];
  });
  vi.spyOn(reads, "rankUpcoming").mockImplementation(async (db) => {
    forDb(db).steps.push("rank");
    return null;
  });
  vi.spyOn(reads, "listUpcoming").mockImplementation(async (db) => {
    await step(forDb(db), "upcoming");
    return { rows: [], total: 0, totalPages: 1, hasMore: false };
  });
  vi.spyOn(reads, "listCalendarPast").mockImplementation(async (db) => {
    await step(forDb(db), "past");
    return [];
  });
  vi.spyOn(reads, "persistedDiscordIds").mockImplementation(async (db) => {
    await step(forDb(db), "dedupe");
    return new Set<string>();
  });
  vi.spyOn(reads, "listPast").mockImplementation(async (db) => {
    forDb(db).steps.push("archive");
    return { rows: [], totalPages: 1, hasMore: false };
  });
});
afterEach(async () => {
  for (const s of scenarios.values()) for (const g of Object.values(s.holds)) g.released.resolve();
  await Promise.allSettled(requests);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  __resetAnonEventCacheForTests();
  __resetReleaseForTests();
});

describe("calendar model phase timing", () => {
  function load(s: Scenario, phases: Recorder) {
    return loadCalendarPageModel({
      db: s.db,
      discord: s.source,
      input: resolveCalendarInput({}),
      includeDrafts: false,
      phases,
    });
  }

  it("measures overlapping canonical and Discord reads, then Discord deduplication", async () => {
    const s = scenario();
    const phases = recorder(() => now);
    const games = hold(s, "games");
    const upcoming = hold(s, "upcoming");
    const past = hold(s, "past");
    const discord = hold(s, "discord");
    const dedupe = hold(s, "dedupe");
    const pending = load(s, phases);
    await Promise.all([games, upcoming, past, discord].map((gate) => gate.entered.promise));
    expect(s.steps).toEqual(["games", "upcoming", "past", "discord"]);
    now = 5;
    games.released.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(phases.snapshot()).toEqual({});
    now = 15;
    upcoming.released.resolve();
    past.released.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(phases.snapshot()).toEqual({ canonical_read: 15 });
    expect(s.steps).not.toContain("dedupe");
    now = 25;
    discord.released.resolve();
    await dedupe.entered.promise;
    now = 30;
    dedupe.released.resolve();
    await pending;
    expect(phases.snapshot()).toEqual({
      canonical_read: 15,
      discord_snapshot: 25,
      discord_dedupe: 5,
    });
  });

  it("records the failed canonical read without waiting on Discord or losing the original error", async () => {
    const s = scenario();
    const phases = recorder(() => now);
    const original = new TypeError("private-canonical-failure");
    s.rejection = { at: "upcoming", error: original };
    const upcoming = hold(s, "upcoming");
    const discord = hold(s, "discord");
    const pending = load(s, phases);
    await Promise.all([upcoming.entered.promise, discord.entered.promise]);
    now = 13;
    upcoming.released.resolve();
    await expect(pending).rejects.toBe(original);
    expect(phases.snapshot()).toEqual({ canonical_read: 13 });
    now = 17;
    discord.released.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(phases.snapshot()).toEqual({ canonical_read: 13, discord_snapshot: 17 });
    expect(s.steps).not.toContain("dedupe");
  });
});

describe("Kit calendar final request log", () => {
  it("awaits admission, database and Discord reads, and cache settlement before logging", async () => {
    const s = scenario();
    const guard = hold(s, "guard");
    const upcoming = hold(s, "upcoming");
    const discord = hold(s, "discord");
    const dedupe = hold(s, "dedupe");
    const settle = hold(s, "settle");
    const clones = vi.spyOn(Response.prototype, "clone");
    const text = Response.prototype.text;
    const bodyReads = vi.spyOn(Response.prototype, "text").mockImplementationOnce(async function (
      this: Response,
    ) {
      await step(s, "settle");
      return text.call(this);
    });
    const pending = get(s);
    await guard.entered.promise;
    expect(s.steps).toEqual(["guard"]);
    expect(entries()).toEqual([]);
    now = 5;
    guard.released.resolve();
    await Promise.all([upcoming.entered.promise, discord.entered.promise]);
    expect(s.steps).toEqual(["guard", "db", "games", "upcoming", "past", "discord"]);
    now = 20;
    upcoming.released.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(s.steps).not.toContain("dedupe");
    expect(entries()).toEqual([]);
    now = 30;
    discord.released.resolve();
    await dedupe.entered.promise;
    now = 35;
    dedupe.released.resolve();
    await settle.entered.promise;
    expect(entries()).toEqual([]);
    now = 42;
    settle.released.resolve();
    const response = await pending;
    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toBe(RAY_A);
    expect(response.headers.get("cache-control")).toBe("public, max-age=60");
    expect(response.headers.get("content-type")).toBe("text/html; charset=UTF-8");
    expect(response.headers.get("vary")).toBe("Cookie, X-Two-Island");
    expect(response.headers.get("x-two-renderer")).toBe("kit");
    expect(response.headers.has("server-timing")).toBe(false);
    expect(response.headers.has("calendar_phase_ms")).toBe(false);
    expect(response.bodyUsed).toBe(false);
    expect(clones).toHaveBeenCalledOnce();
    expect(bodyReads).toHaveBeenCalledOnce();
    expect(await response.text()).toContain('data-island="events-calendar"');
    expect(s.steps).toEqual([
      "guard",
      "db",
      "games",
      "upcoming",
      "past",
      "discord",
      "dedupe",
      "settle",
    ]);
    expect(entries()).toHaveLength(1);
    finalEntry(RAY_A, 42);
  });

  it("bypasses shared cache for an anonymous request carrying a stray cookie", async () => {
    const s = scenario();
    const clones = vi.spyOn(Response.prototype, "clone");
    const bodyReads = vi.spyOn(Response.prototype, "text");
    for (const ray of [RAY_A, RAY_B]) {
      s.steps = [];
      const response = await get(s, "/events", ray, { headers: { cookie: "stray=fixture" } });
      expect(response.status).toBe(200);
      expect(s.steps).toEqual(["guard", "db", "games", "upcoming", "past", "discord", "dedupe"]);
      expect(response.bodyUsed).toBe(false);
      finalEntry(ray, 0);
    }
    expect(clones).not.toHaveBeenCalled();
    expect(bodyReads).not.toHaveBeenCalled();
  });

  it("logs only admission for an early 429 and never acquires the model/session", async () => {
    const s = scenario();
    s.limited = true;
    const guard = hold(s, "guard");
    const pending = get(s);
    await guard.entered.promise;
    now = 9;
    guard.released.resolve();
    const response = await pending;
    expect(response.status).toBe(429);
    expect(await response.text()).toBe("fixture throttled");
    expect(response.headers.get("retry-after")).toBe("60");
    expect(response.headers.get("cache-control")).toBe("no-store, private");
    expect(s.steps).toEqual(["guard"]);
    finalEntry(RAY_A, 9, 429);
  });

  it("does not populate phases on validation rejection before admission", async () => {
    const s = scenario();
    const response = await get(s, `/events?q=${"x".repeat(256)}`);
    expect(response.status).toBe(422);
    expect(s.steps).toEqual([]);
    finalEntry(RAY_A, 0, 422);
  });

  it("preserves the rejecting guard's error identity/status and bounded final logging", async () => {
    const s = scenario();
    const report = vi.spyOn(alerts, "alertRequestError");
    const original = new RangeError("private-SQL-and-session-detail");
    s.rejection = { at: "guard", error: original };
    const guard = hold(s, "guard");
    const pending = get(s);
    await guard.entered.promise;
    now = 11;
    guard.released.resolve();
    const response = await pending;
    expect(response.status).toBe(500);
    expect(report.mock.calls[0]?.[0]).toBe(original);
    expect(await response.text()).not.toContain(original.message);
    expect(s.steps).toEqual(["guard"]);
    expect(requestEntry()).toMatchObject({
      status: 500,
      duration_ms: 11,
      error_class: "RangeError",
      route: "/events",
      release: RELEASE,
    });
    expect(JSON.stringify(entries())).not.toContain(original.message);
  });

  it("does not await an unrelated pending Discord branch after canonical rejects", async () => {
    const s = scenario();
    const original = new TypeError("private-canonical-failure");
    const report = vi.spyOn(alerts, "alertRequestError");
    s.rejection = { at: "upcoming", error: original };
    const upcoming = hold(s, "upcoming");
    const discord = hold(s, "discord");
    const pending = get(s);
    await Promise.all([upcoming.entered.promise, discord.entered.promise]);
    now = 13;
    upcoming.released.resolve();
    try {
      const response = await pending;
      expect(response.status).toBe(503);
      expect(report.mock.calls[0]?.[0]).toBe(original);
      expect(s.steps).not.toContain("dedupe");
      expect(await response.text()).not.toContain(original.message);
      expect(requestEntry()).toMatchObject({
        status: 503,
        duration_ms: 13,
        error_class: "TypeError",
        route: "/events",
        release: RELEASE,
      });
      expect(JSON.stringify(entries())).not.toContain(original.message);
    } finally {
      discord.released.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  });

  it("keeps interleaved request durations attached to their own existing request_id and release", async () => {
    const a = scenario();
    const b = scenario();
    const guardA = hold(a, "guard");
    const upcomingB = hold(b, "upcoming");
    const pendingA = get(a, "/events", RAY_A);
    await guardA.entered.promise;
    now = 3;
    const pendingB = get(b, "/events", RAY_B);
    await upcomingB.entered.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    now = 8;
    upcomingB.released.resolve();
    expect((await pendingB).status).toBe(200);
    finalEntry(RAY_B, 5);
    now = 10;
    guardA.released.resolve();
    expect((await pendingA).status).toBe(200);
    finalEntry(RAY_A, 10);
    expect(entries()).toHaveLength(2);
  });

  it.each([
    "https://togetherweown.com",
    "https://preview.example.test",
    "http://localhost:8787",
    `${STAGING}/`,
    "",
  ])("keeps the existing request log shape for APP_URL %s", async (appUrl) => {
    const s = scenario(appUrl);
    const response = await siteApp.request(
      new URL("/events", appUrl || STAGING),
      { headers: { "cf-ray": RAY_A } },
      s.bindings,
    );
    expect(response.status).toBe(appUrl ? 200 : 404);
    expect(requestEntry()).not.toHaveProperty("calendar_phase_ms");
    expect(Object.keys(requestEntry()).sort()).toEqual([
      "build_sha",
      "colo",
      "duration_ms",
      "error_class",
      "event",
      "method",
      "release",
      "request_id",
      "route",
      "status",
    ]);
  });

  it.each([
    ["/events/past", 200],
    ["/other", 404],
    ["/missing", 404],
    ["/events/unknown", 401],
  ] as const)("keeps phase attribution off other route %s", async (path, status) => {
    const s = scenario();
    const response = await get(s, path);
    expect(response.status).toBe(status);
    expect(requestEntry()).not.toHaveProperty("calendar_phase_ms");
  });

  it("does not add phase attribution for HEAD on the Kit route", async () => {
    const s = scenario();
    const response = await get(s, "/events", RAY_A, { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
    expect(requestEntry()).not.toHaveProperty("calendar_phase_ms");
  });

  it("keeps member responses private and outside anonymous attribution", async () => {
    const s = scenario();
    const sessions = createMemorySessionStore();
    const cookie = await cookieFor(sessions, {
      ...MEMBER,
      userId: "private-member",
      username: "private-user",
    });
    Object.assign(s.bindings, { SESSION_STORE: sessions });
    const clones = vi.spyOn(Response.prototype, "clone");
    const bodyReads = vi.spyOn(Response.prototype, "text");
    const response = await get(s, "/events", RAY_A, {
      headers: { cookie: cookie + "; s=private-session-marker" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(clones).not.toHaveBeenCalled();
    expect(bodyReads).not.toHaveBeenCalled();
    expect(requestEntry()).not.toHaveProperty("calendar_phase_ms");
    expect(JSON.stringify(entries())).not.toContain(cookie);
    expect(JSON.stringify(entries())).not.toMatch(
      /private-member|private-user|private-session-marker/,
    );
  });

  it("never publishes query/header/payload values as phase keys or data", async () => {
    const s = scenario();
    const response = await get(
      s,
      "/events?game=private-game-marker&event=private-input-marker",
      RAY_A,
      {
        headers: {
          authorization: "Bearer private-header-marker",
          "x-calendar-phase": "private-label-marker",
        },
      },
    );
    expect(response.status).toBe(200);
    finalEntry(RAY_A, 0);
    expect(JSON.stringify(entries())).not.toMatch(
      /private-game-marker|private-input-marker|private-header-marker|private-label-marker/,
    );
    expect(response.headers.has("server-timing")).toBe(false);
    expect(response.headers.has("calendar_phase_ms")).toBe(false);
  });
});
