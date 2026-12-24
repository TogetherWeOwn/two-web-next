import type { Context } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordQueuePreviewAccess } from "../src/admin/queue-preview";
import { recordQueueRedispatchAccess, respondQueueRedispatch } from "../src/admin/queue-redispatch";
import { fetchSourceEvidence } from "../src/admin/source-evidence";
import { handleAgentEvents } from "../src/agent-events/route";
import { readKitHomeCounts } from "../src/counts";
import { FALLBACK_RANKS } from "../src/home-copy";
import type { Db } from "../src/db/index";
import type { Env, JobsEnv } from "../src/env";
import { pgDiscordSnapshotStore } from "../src/events/discord-snapshot-postgres";
import { handleCommunityRanksScheduled } from "../src/games/community-ranks";
import { handleDealsScheduled } from "../src/games/deals-job";
import { handleGameStatsScheduled } from "../src/games/game-stats-job";
import { handleGlobalRanksScheduled } from "../src/games/global-ranks";
import { handleIgdbScheduled } from "../src/games/igdb-job";
import { handleSteamPopularityScheduled } from "../src/games/steam-popularity-job";
import { handleSteamStoreExtrasScheduled } from "../src/games/store-extras-job";
import { issueLoginSession } from "../src/http/login-session";
import { PRUNE_CRON, RECONCILE_CRON } from "../src/jobs/constants";
import {
  type FailedJobPreview,
  loadRedispatchCandidate,
  previewFailedJob,
} from "../src/jobs/preview";
import { enqueueSyncEvent, handleQueue, handleScheduled } from "../src/jobs/worker";
import { loadSparksRanking } from "../src/leaderboards/sparks";
import { readLiveSocketSession } from "../src/live/socket-route";
import { readOwnedMemberStats } from "../src/profiles/stats";
import { STAGING_APP_URL } from "../src/qa";
import { createMemorySessionStore } from "../src/sessions";
import { readinessResponse } from "../src/up-response";

const database = vi.hoisted(() => ({
  workFails: false,
  closesUntilFailure: 0,
  closed: 0,
}));
const CLOSE_FAILED = "synthetic close failure";

function client() {
  const query = async () => {
    if (database.workFails) throw new Error("synthetic work failure");
    return Object.assign([], { count: 0 });
  };
  // postgres.js starts a query only when something awaits it.
  const lazy = () => ({
    then: (...args: Parameters<Promise<unknown>["then"]>) => query().then(...args),
    values: query,
  });
  const sql = Object.assign(() => lazy(), {
    begin: async (...args: unknown[]) => (args.at(-1) as (tx: unknown) => unknown)(sql),
    end: async () => {
      if (database.closed++ >= database.closesUntilFailure) throw new Error(CLOSE_FAILED);
    },
    json: (value: unknown) => value,
    reserve: async (): Promise<unknown> =>
      Object.assign(() => lazy(), { unsafe: lazy, release: () => {} }),
    unsafe: lazy,
    options: { parsers: {}, serializers: {} },
  });
  return sql;
}
vi.mock("postgres", () => ({ default: () => client() }));

const hourly = { cron: RECONCILE_CRON, scheduledTime: Date.now() } as ScheduledController;
const env = {
  APP_URL: STAGING_APP_URL,
  DATABASE_URL: "postgres://agent_test@agent-testdb:5432/two_web_next",
  BOT_DATABASE_URL: "postgres://agent_test@agent-testdb:5432/two_web_next",
  SESSION_SECRET: "synthetic-session-secret-of-32-bytes",
  AGENT_EVENTS_ENABLED: "true",
  AGENT_EVENTS_CALLER_AGENT_ID: "synthetic",
  DEALS_HUB_ENABLED: "true",
  GAME_EXTRAS_ENABLED: "true",
  GAME_RANKS_ENABLED: "true",
  IGDB_GAMES_ENABLED: "true",
  TWITCH_CLIENT_ID: "synthetic",
  TWITCH_CLIENT_SECRET: "synthetic",
  SOURCE_EVIDENCE_VERIFIER_ENABLED: "true",
  SOURCE_EVIDENCE_VERIFIER_TOKEN: "synthetic-verifier-token-of-32-bytes",
  SOURCE_EVIDENCE_VERIFIER_INCIDENT_ID: "7",
  SOURCE_EVIDENCE_VERIFIER_ISSUED_AT: String(Date.now()),
  SOURCE_EVIDENCE_VERIFIER_EXPIRES_AT: String(Date.now() + 600_000),
  SYNC_EVENT_QUEUE: { send: async () => {} },
  INTERNAL_ACTION_QUEUE: { send: async () => {} },
} as unknown as Env & JobsEnv;
const preview = {
  failure: { id: 7, kind: "sync-event", failedAt: "2026-01-01T00:00:00.000Z" },
  observedAt: "2026-01-01T00:00:00.000Z",
  disposition: { action: "replay", reason: "synthetic" },
} as unknown as FailedJobPreview;

let warnings: unknown[][];
beforeEach(() => {
  Object.assign(database, { workFails: false, closesUntilFailure: 0, closed: 0 });
  warnings = [];
  for (const level of ["info", "warn", "error"] as const)
    vi.spyOn(console, level).mockImplementation((...args) => void warnings.push(args));
  vi.stubGlobal("fetch", () => Promise.reject(new Error("synthetic network refusal")));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("work that must fail when its connection does not close", () => {
  const strict: [string, () => Promise<unknown>][] = [
    ["queue preview audit", () => recordQueuePreviewAccess(env, "1", preview)],
    ["queue redispatch audit", () => recordQueueRedispatchAccess(env, "1", preview, "attempted")],
    [
      "source evidence",
      () =>
        fetchSourceEvidence(
          new Request(`${STAGING_APP_URL}/`, {
            headers: { authorization: `Bearer ${env.SOURCE_EVIDENCE_VERIFIER_TOKEN}` },
          }),
          env,
          "7",
        ),
    ],
    ["queue preview", () => previewFailedJob(env, 7)],
    ["redispatch candidate", () => loadRedispatchCandidate(env, 7)],
    ["Discord snapshot", () => pgDiscordSnapshotStore(() => client() as never).claim("key")],
    ["community ranks", () => handleCommunityRanksScheduled(hourly, env)],
    ["global ranks", () => handleGlobalRanksScheduled(hourly, env)],
    ["deals", () => handleDealsScheduled(hourly, env)],
    ["game catalog", () => handleIgdbScheduled(hourly, env)],
    ["Steam popularity", () => handleSteamPopularityScheduled(hourly, env, "synthetic")],
    ["store extras", () => handleSteamStoreExtrasScheduled(hourly, env)],
    ["game stats", () => handleGameStatsScheduled(hourly, env)],
    ["sparks ranking", () => loadSparksRanking(env, {} as Db)],
    ["live socket session", () => readLiveSocketSession(env, "ref")],
  ];

  it.each(strict)(
    "%s rejects with the close error, whether or not the work did",
    async (_, run) => {
      await expect(run()).rejects.toThrow(CLOSE_FAILED);
      database.workFails = true;
      await expect(run()).rejects.toThrow(CLOSE_FAILED);
      expect(database.closed).toBe(2);
    },
  );

  it("a redispatch answers 503 after its audit closed cleanly", async () => {
    database.closesUntilFailure = 1;
    const c = {
      env: {
        ...env,
        REDISPATCH_DEPS: { loadCandidate: async () => ({ preview, eventKey: "synthetic" }) },
      },
      get: () => ({ id: "1" }),
      json: (body: unknown, status: number) => Response.json(body, { status }),
    } as unknown as Context;
    expect((await respondQueueRedispatch(c as never, 7)).status).toBe(503);
    expect(database.closed).toBe(2);
  });

  it("sign-in reports the member record as failed and home counts report unavailable", async () => {
    await issueLoginSession(
      {
        request: new Request(STAGING_APP_URL),
        env,
        requestId: "synthetic",
        appendCookie: () => {},
      },
      createMemorySessionStore(),
      { userId: "1", username: "synthetic", avatar: null, member: true, moderator: false },
    );
    expect(warnings.filter(([message]) => message === "roster upsert failed")).toHaveLength(1);
    const { counts } = await readKitHomeCounts(env, undefined);
    expect(counts).toEqual({ memberCount: null, onlineCount: null, ranks: FALLBACK_RANKS });
    expect(warnings.filter(([message]) => message === "Counts read unavailable")).toHaveLength(2);
  });
});

describe("work whose result outlives a failed close", () => {
  const settled = async (work: Promise<unknown>) =>
    work.then(
      () => "finished",
      (error: Error) => error.message,
    );
  const background = async (run: (wait: (work: Promise<unknown>) => void) => Promise<unknown>) => {
    const waiting: Promise<unknown>[] = [];
    const response = await run((work) => void waiting.push(work));
    await Promise.all(waiting);
    return response;
  };
  const tolerant: [string, () => Promise<unknown>, string][] = [
    [
      "event sync dispatch",
      () =>
        enqueueSyncEvent(env, {
          kind: "sync-event",
          eventKey: "synthetic",
          idempotencyKey: crypto.randomUUID(),
        }),
      "synthetic work failure",
    ],
    [
      "queue consumer",
      () => handleQueue({ messages: [] } as unknown as MessageBatch, env),
      "finished",
    ],
    [
      "scheduled jobs",
      () => handleScheduled({ ...hourly, cron: PRUNE_CRON } as ScheduledController, env),
      "synthetic work failure",
    ],
    [
      "agent events",
      () =>
        background((wait) =>
          handleAgentEvents(new Request(STAGING_APP_URL, { method: "POST" }), env, "id", wait),
        ),
      "finished",
    ],
    ["readiness", () => background((wait) => readinessResponse(env, wait)), "finished"],
    [
      "member stats",
      () =>
        readOwnedMemberStats(
          { $client: client(), execute: () => client() } as never,
          "1",
          new AbortController().signal,
        ),
      "finished",
    ],
  ];

  it.each(tolerant)("%s never reports the close error", async (_, run, whenWorkFails) => {
    expect(await settled(run())).toBe("finished");
    database.workFails = true;
    expect(await settled(run())).toBe(whenWorkFails);
    expect(database.closed).toBeGreaterThanOrEqual(2);
  });
});
