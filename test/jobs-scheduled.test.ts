import postgres from "postgres";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobsEnv } from "../src/env";
import { PRUNE_CRON, RECONCILE_CRON } from "../src/jobs/constants";
import { pgQueueLedger, pgUniqueLock } from "../src/jobs/postgres";
import { uniqueKey } from "../src/jobs/sync-event";
import type { QueueMessage } from "../src/jobs/types";
import { handleScheduled } from "../src/jobs/worker";
import { testDatabaseUrl } from "./helpers/member-data-db";
import { createJobsFixture, type JobsFixture } from "./helpers/jobs-db";

const state = vi.hoisted(() => ({ keys: [] as string[] }));
vi.mock("postgres", async () => {
  const actual = await vi.importActual<{ default: typeof postgres }>("postgres");
  return { ...actual, default: vi.fn(actual.default) };
});
vi.mock(import("../src/jobs/cron"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    reconcileEvents: (deps: Parameters<typeof actual.reconcileEvents>[0]) =>
      actual.reconcileEvents({
        ...deps,
        writeTransaction: undefined,
        events: {
          ...deps.events,
          closeFinished: async () => 0,
          materializeSeries: async () => 0,
          staleEventKeys: async () => state.keys,
          pendingSync: async () => null,
        },
      }),
  };
});

const controller = (cron: string) => ({ cron, scheduledTime: Date.now(), noRetry() {} });
const envFor = (send: (body: unknown) => Promise<unknown>) =>
  ({
    DATABASE_URL: process.env.DATABASE_URL!,
    SYNC_EVENT_QUEUE: { send },
    INTERNAL_ACTION_QUEUE: { send: async () => {} },
  }) as unknown as JobsEnv;

describe.skipIf(!process.env.DATABASE_URL)("scheduled worker (test Postgres)", () => {
  let fixture: JobsFixture | undefined;
  let sql: postgres.Sql;
  let realPostgres: typeof postgres;

  beforeEach(async () => {
    realPostgres = (await vi.importActual<{ default: typeof postgres }>("postgres")).default;
    vi.mocked(postgres).mockImplementation(realPostgres);
    fixture = await createJobsFixture(process.env.DATABASE_URL!, { max: 4 });
    sql = fixture.client;
    state.keys = ["first", "second"];
    const schemaName = fixture.schemaName;
    vi.mocked(postgres).mockImplementation(((raw: string, options: postgres.Options<{}>) => {
      const url = testDatabaseUrl(raw);
      return realPostgres(url.href, {
        ...options,
        port: 5432,
        connect_timeout: 5,
        password: () => url.password,
        connection: { search_path: schemaName },
        onnotice: () => {},
      });
    }) as typeof postgres);
  });
  afterEach(async () => {
    if (realPostgres) vi.mocked(postgres).mockImplementation(realPostgres);
    await fixture?.dispose();
    fixture = undefined;
  });

  it("isolates a throwing key and keeps accepted ledger rows in the same pass", async () => {
    const accepted: QueueMessage[] = [];
    const env = envFor(async (body) => {
      const message = body as QueueMessage;
      if (message.kind === "sync-event" && message.eventKey === "second")
        throw new Error("later send failed");
      accepted.push(message);
    });
    await expect(handleScheduled(controller(RECONCILE_CRON), env)).resolves.toBeUndefined();
    expect(accepted).toHaveLength(1);
    const rows = await sql`select job_id, key from queue_jobs`;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ job_id: accepted[0]!.jobId, key: uniqueKey("first") });
    expect(
      await sql`select key from job_unique_locks where key = ${uniqueKey("first")}`,
    ).toHaveLength(1);
    state.keys = [];
    await handleScheduled(controller(RECONCILE_CRON), env);
    expect(await sql`select job_id from queue_jobs`).toHaveLength(1);
  });

  it("a fully failed multi-key pass rethrows to preserve the scheduled.failing page", async () => {
    state.keys = ["down1", "down2"];
    const errorCalls: unknown[][] = [];
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation((...args: unknown[]) => void errorCalls.push(args));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const env = envFor(async () => {
        throw new Error("queue down");
      });
      await expect(handleScheduled(controller(RECONCILE_CRON), env)).rejects.toThrow("queue down");
      const lines = errorCalls
        .filter((args) => args.length === 1 && typeof args[0] === "string")
        .map((args) => JSON.parse(args[0] as string) as Record<string, unknown>)
        .filter((line) => line.event === "scheduled.failing");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ job: "events:reconcile", exception: "Error" });
      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(infoSpy).not.toHaveBeenCalled();
      expect(await sql`select job_id from queue_jobs`).toHaveLength(0);
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });

  it("sends the bot every website hide, and only a refusal pages, without stopping reconcile", async () => {
    const [hidden, shown] = ["100000000000000701", "100000000000000702"];
    for (const id of [hidden, shown, "not-a-discord-id"]) {
      await sql`insert into users (id, username) values (${id}, ${id})`;
      await sql`insert into profiles (user_id, leaderboard_opt_out) values (${id}, ${id !== shown})`;
    }
    const bodies: Record<string, unknown>[] = [];
    const answers = [
      { ok: false, error: { code: "internal", message: "m", retryable: true } },
      { ok: true, result: { applied: false } },
      { ok: true, result: { applied: false, skipped: "superseded" } },
      { ok: true, result: { applied: false, skipped: "guild_purged" } },
      { ok: true, result: { applied: true } },
    ];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      const answer = answers[bodies.length - 1]!;
      return Response.json(answer, { status: answer.ok ? 200 : 500 });
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const warns = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const purged = () =>
      warns.mock.calls.filter(
        ([, fields]) =>
          (fields as { event?: string } | undefined)?.event === "leaderboard_hides.guild_purged",
      ).length;
    const pages = () =>
      errors.mock.calls.map(([line]) => (JSON.parse(String(line)) as { job: string }).job);
    const SYNTHETIC_GUILD_ID = "100000000000000001";
    let dispatched = 0;
    const env = {
      ...envFor(async () => void dispatched++),
      BOT_ENDPOINT_URL: "https://bot.example.test",
      BOT_KEY_ID: "web-jobs",
      BOT_SHARED_SECRET: "fixture-secret",
      DISCORD_GUILD_ID: SYNTHETIC_GUILD_ID,
    } as JobsEnv;
    try {
      state.keys = ["first"];
      await handleScheduled(controller(RECONCILE_CRON), env);
      expect(dispatched).toBe(1);
      expect(pages()).toEqual(["leaderboard:hides"]);
      await handleScheduled(controller(RECONCILE_CRON), env);
      expect(pages()).toHaveLength(2);
      for (const warned of [0, 1]) {
        await handleScheduled(controller(RECONCILE_CRON), env);
        expect([pages().length, purged()]).toEqual([2, warned]);
      }
      await sql`update profiles set leaderboard_opt_out = user_id = ${shown}`;
      await handleScheduled(controller(RECONCILE_CRON), env);
      expect([pages().length, purged()]).toEqual([2, 1]);
      expect(bodies.map((body) => body.member_ids)).toEqual([
        [hidden],
        [hidden],
        [hidden],
        [hidden],
        [shown],
      ]);
      expect(bodies[0]).toMatchObject({
        action: "leaderboard_hides.sync",
        guild_id: SYNTHETIC_GUILD_ID,
        as_of: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
      });
      expect(String(bodies[4]!.as_of) > String(bodies[0]!.as_of)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("an early consumer sees and settles committed rows before flight completion", async () => {
    state.keys = ["first"];
    let consumed = false;
    const env = envFor(async (body) => {
      const message = body as QueueMessage;
      expect(message.jobId).toBeDefined();
      const [row] = await sql`select job_id from queue_jobs where job_id = ${message.jobId!}::uuid`;
      expect(row).toBeDefined();
      expect(
        await sql`select key from job_unique_locks where key = ${uniqueKey("first")}`,
      ).toHaveLength(1);
      const ledger = pgQueueLedger(sql);
      await ledger.reserved(message.jobId!);
      await ledger.dequeued(message.jobId!);
      expect(message.kind).toBe("sync-event");
      if (message.kind === "sync-event")
        await pgUniqueLock(sql).release(uniqueKey("first"), message.leaseToken!);
      consumed = true;
    });
    await handleScheduled(controller(RECONCILE_CRON), env);
    expect(consumed).toBe(true);
    expect(await sql`select job_id from queue_jobs`).toHaveLength(0);
    expect(await sql`select key from job_unique_locks`).toHaveLength(0);
  });

  it("prune uses the reserved pool and creates sessions before the first web request", async () => {
    await sql`insert into join_attempts (outcome, source, request_id, created_at)
      values ('added', 'site', 'expired', now() - interval '14 months')`;
    const send = vi.fn(async (_body: unknown) => {});
    await handleScheduled(controller(PRUNE_CRON), envFor(send));
    expect(await sql`select id from join_attempts`).toHaveLength(0);
    expect(await sql`select token_hash from web_sessions`).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });
});
