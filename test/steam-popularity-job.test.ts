import postgres from "postgres";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { JobsEnv } from "../src/env";
import { handleSteamPopularityScheduled } from "../src/games/steam-popularity-job";
import { RECONCILE_CRON } from "../src/jobs/constants";

vi.mock("postgres", () => ({ default: vi.fn() }));

const appId = 987654321;
const privateText = "synthetic-provider-text";
const controller = { cron: RECONCILE_CRON, scheduledTime: Date.UTC(2026, 11, 5), noRetry: vi.fn() };
const release = "a".repeat(40);
const env = {
  IGDB_GAMES_ENABLED: "true",
  DATABASE_URL: "postgres://synthetic.invalid/never-connected",
  CF_VERSION_METADATA: { tag: release },
} as JobsEnv;
const invocationId = crypto.randomUUID();
const fetcher = vi.fn<typeof fetch>();
const run = () => handleSteamPopularityScheduled(controller, env, invocationId);
const player = () =>
  Response.json({ response: { result: 1, player_count: 21 }, extra: privateText });
const review = () =>
  Response.json({ success: 1, query_summary: { total_reviews: 200, total_positive: 180 } });

type Scenario = {
  due?: [players: number, reviews: number];
  writes?: [players: number, reviews: number];
  budget?: "open" | "blocked" | "one-left";
  blockCheckFails?: boolean;
  writeFails?: boolean;
};

function database({
  due = [0, 0],
  writes = due,
  budget = "open",
  blockCheckFails,
  writeFails,
}: Scenario = {}) {
  const block = vi.fn();
  const reserve = vi.fn(
    (calls: unknown) => budget === "open" || (budget === "one-left" && calls === 1),
  );
  const reschedule = vi.fn();
  const prune = vi.fn(() => ({ count: 2 }));
  const end = vi.fn(async () => {});
  const sql = Object.assign(
    async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const statement = strings.join("?").trim();
      if (statement.startsWith("INSERT INTO game_steam_apps")) return;
      if (statement.startsWith("WITH catalog AS")) {
        return Array.from({ length: due[values[0] ? 0 : 1] }, (_, index) => ({
          app_id: appId + index,
          tracked: true,
        }));
      }
      if (statement.startsWith("INSERT INTO steam_api_budget"))
        return reserve(values[0]) ? [{ id: 1 }] : [];
      if (statement.startsWith("UPDATE steam_api_budget")) return block(...values);
      if (statement.startsWith("SELECT ceil(")) {
        if (blockCheckFails) throw new Error(privateText);
        return budget === "blocked" && reserve.mock.calls.length ? [{ seconds: 120 }] : [];
      }
      if (statement.startsWith("UPDATE game_steam_apps app SET\n        next_players_at")) return;
      if (statement.startsWith("UPDATE game_steam_apps SET")) return reschedule(...values);
      if (statement.startsWith("INSERT INTO game_steam_player_samples")) {
        if (writeFails) throw new Error(privateText);
        return { count: writes[0] };
      }
      if (statement.startsWith("UPDATE game_steam_apps app SET\n        review_total"))
        return { count: writes[1] };
      if (statement.startsWith("DELETE FROM game_steam_player_samples")) return prune();
      throw new Error(`Unexpected fixture query: ${statement}`);
    },
    {
      begin: <T>(work: (tx: unknown) => Promise<T>) => work(sql),
      json: (value: unknown) => value,
      unsafe: vi.fn(),
      end,
    },
  );
  vi.mocked(postgres).mockReturnValue(sql as unknown as postgres.Sql);
  return { block, reschedule, prune, end };
}

function log(level: "info" | "warn" = "info") {
  const calls = vi.mocked(console[level]).mock.calls;
  expect(calls).toHaveLength(1);
  const event = calls[0]?.[0];
  const serialized = JSON.stringify(event);
  expect(serialized).not.toContain(privateText);
  expect(serialized).not.toContain(String(appId));
  expect(serialized).not.toContain("steampowered.com");
  return event;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", fetcher);
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("reports an empty scheduled pass with bounded fields and a prune count", async () => {
  const db = database();
  await run();
  const empty = { claimed: 0, attempted: 0, committed: 0, stop: "no_due" };
  expect(log()).toMatchObject({
    event: "steam_popularity",
    outcome: "no_work",
    invocation_id: invocationId,
    scheduled_time_ms: controller.scheduledTime,
    duration_ms: expect.any(Number),
    players: empty,
    reviews: empty,
    pruned: 2,
    release,
  });
  expect(fetcher).not.toHaveBeenCalled();
  expect(db.prune).toHaveBeenCalledTimes(1);
  expect(db.end).toHaveBeenCalledExactlyOnceWith({ timeout: 1 });
});

it.each([1, 0])("reports %i acknowledged writes per poll", async (writes) => {
  database({ due: [1, 1], writes: [writes, writes] });
  fetcher.mockImplementation(async (input) =>
    String(input).includes("appreviews") ? review() : player(),
  );
  await run();
  const poll = { claimed: 1, attempted: 1, committed: writes, unavailable: 0, stop: "complete" };
  expect(log()).toMatchObject({
    outcome: writes ? "samples_committed" : "no_change",
    players: poll,
    reviews: poll,
  });
});

it.each([
  ["blocked", "provider_backoff"],
  ["one-left", "budget_denied"],
] as const)("reports %s budget with bounded write counts", async (budget, outcome) => {
  const peerWrites = Number(budget === "one-left");
  const db = database({ due: [2, peerWrites], budget });
  fetcher.mockImplementation(async () => review());
  await run();
  expect(log()).toMatchObject({
    outcome,
    players: { claimed: 0, attempted: 0, stop: outcome },
    reviews: { committed: peerWrites },
  });
  expect(fetcher).toHaveBeenCalledTimes(peerWrites);
  expect(db.reschedule).not.toHaveBeenCalled();
});

it("keeps the first sample on a 429 and retries the remaining app", async () => {
  const db = database({ due: [2, 0], writes: [1, 0] });
  fetcher
    .mockResolvedValueOnce(player())
    .mockResolvedValueOnce(
      new Response(privateText, { status: 429, headers: { "retry-after": "120" } }),
    );
  await run();
  expect(log()).toMatchObject({
    outcome: "provider_backoff",
    players: { claimed: 2, attempted: 2, committed: 1 },
  });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(db.block).toHaveBeenCalledExactlyOnceWith(120);
  expect(db.reschedule).toHaveBeenCalledExactlyOnceWith(true, true, [appId + 1]);
});

it.each(["unavailable response", "rejected write"])(
  "retains peer commits after a player %s",
  async (failure) => {
    const writeFails = failure === "rejected write";
    const db = database({ due: [1, 1], writeFails });
    fetcher.mockImplementation(async (input) => {
      if (String(input).includes("appreviews")) return review();
      return writeFails ? player() : new Response(privateText);
    });
    if (writeFails) await expect(run()).rejects.toThrow("Steam popularity refresh failed");
    else await run();
    expect(log("warn")).toMatchObject({
      outcome: "partial_failure",
      invocation_id: invocationId,
      players: { attempted: 1, committed: 0, unavailable: Number(!writeFails), failed: writeFails },
      reviews: { committed: 1, failed: false },
      pruned: 2,
    });
    expect(db.prune).toHaveBeenCalledTimes(1);
    expect(db.end).toHaveBeenCalledExactlyOnceWith({ timeout: 1 });
  },
);

it("reschedules on a failed block check before contacting Steam", async () => {
  const db = database({ due: [1, 0], blockCheckFails: true });
  await run();
  expect(log("warn")).toMatchObject({
    outcome: "failed",
    players: { claimed: 1, attempted: 0, committed: 0, stop: "block_check_failed" },
  });
  expect(fetcher).not.toHaveBeenCalled();
  expect(db.block).not.toHaveBeenCalled();
  expect(db.reschedule).toHaveBeenCalledExactlyOnceWith(true, true, [appId]);
});
