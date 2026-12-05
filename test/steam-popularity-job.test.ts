import postgres from "postgres";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobsEnv } from "../src/env";
import { handleSteamPopularityScheduled } from "../src/games/steam-popularity-job";
import { RECONCILE_CRON } from "../src/jobs/constants";

vi.mock("postgres", () => ({ default: vi.fn() }));

const appId = 987654321;
const privateText = "synthetic-body-or-error-must-stay-out-of-logs";
const scheduledTime = Date.UTC(2026, 11, 5);
const controller = { cron: RECONCILE_CRON, scheduledTime, noRetry: vi.fn() };
const release = "a".repeat(40);
const env = {
  IGDB_GAMES_ENABLED: "true",
  DATABASE_URL: "postgres://synthetic.invalid/never-connected",
  CF_VERSION_METADATA: { tag: release },
} as JobsEnv;

const playerResponse = () =>
  Response.json({ response: { result: 1, player_count: 21 }, extra: privateText });
const reviewResponse = () =>
  Response.json({
    success: 1,
    query_summary: { total_reviews: 200, total_positive: 180 },
    extra: privateText,
  });

type Fixture = {
  players?: number;
  reviews?: number;
  permit?: boolean;
  blocked?: boolean;
  blockCheckFails?: boolean;
  playerWriteFails?: boolean;
  playerWrites?: number;
  reviewWrites?: number;
};

function installDatabase({
  players = 0,
  reviews = 0,
  permit = true,
  blocked = false,
  blockCheckFails = false,
  playerWriteFails = false,
  playerWrites = players,
  reviewWrites = reviews,
}: Fixture = {}) {
  const reseed = vi.fn();
  const prune = vi.fn(() => ({ count: 2 }));
  const block = vi.fn();
  const reschedule = vi.fn();
  const end = vi.fn(async () => {});
  const sql = Object.assign(
    async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const statement = strings.join("?").trim();
      if (statement.startsWith("INSERT INTO game_steam_apps")) return reseed();
      if (statement.startsWith("WITH catalog AS")) {
        const due = values[0] === true ? players : reviews;
        return Array.from({ length: due }, (_, index) => ({
          app_id: appId + index,
          tracked: true,
          steam_blocked: blocked,
        }));
      }
      if (statement.startsWith("INSERT INTO steam_api_budget")) return permit ? [{ id: 1 }] : [];
      if (statement.startsWith("UPDATE steam_api_budget")) return block(...values);
      if (statement.startsWith("SELECT ceil(")) {
        if (blockCheckFails) throw new Error(privateText);
        return blocked ? [{ seconds: 120 }] : [];
      }
      if (statement.startsWith("UPDATE game_steam_apps app SET\n        next_players_at")) return;
      if (statement.startsWith("UPDATE game_steam_apps SET")) return reschedule(...values);
      if (statement.startsWith("INSERT INTO game_steam_player_samples")) {
        if (playerWriteFails) throw new Error(privateText);
        return { count: playerWrites };
      }
      if (statement.startsWith("UPDATE game_steam_apps app SET\n        review_total")) {
        return { count: reviewWrites };
      }
      if (statement.startsWith("DELETE FROM game_steam_player_samples")) return prune();
      throw new Error(`Unexpected fixture query: ${statement}`);
    },
    {
      begin: <T>(work: (tx: unknown) => Promise<T>): Promise<T> => work(sql),
      json: (value: unknown) => value,
      unsafe: vi.fn(async () => {}),
      end,
    },
  );
  vi.mocked(postgres).mockReturnValue(sql as unknown as postgres.Sql);
  return { reseed, prune, block, reschedule, end };
}

describe("scheduled Steam popularity outcomes", () => {
  const invocationId = crypto.randomUUID();
  const fetcher = vi.fn<typeof fetch>();
  const run = () => handleSteamPopularityScheduled(controller, env, invocationId);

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

  it("reports no due work and retains pruning on an empty pass", async () => {
    const database = installDatabase();
    await run();
    const emptyPoll = {
      claimed: 0,
      attempted: 0,
      committed: 0,
      unavailable: 0,
      stop: "no_due",
      failed: false,
      duration_ms: expect.any(Number),
    };
    expect(console.info).toHaveBeenCalledExactlyOnceWith({
      event: "steam_popularity",
      invocation_id: invocationId,
      scheduled_time_ms: scheduledTime,
      outcome: "no_work",
      duration_ms: expect.any(Number),
      players: emptyPoll,
      reviews: emptyPoll,
      pruned: 2,
      build_sha: release,
      release,
    });
    expect(console.warn).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    expect(database.reseed).toHaveBeenCalledTimes(1);
    expect(database.prune).toHaveBeenCalledTimes(1);
    expect(database.end).toHaveBeenCalledExactlyOnceWith({ timeout: 1 });
  });

  it.each([
    [1, "samples_committed"],
    [0, "no_change"],
  ] as const)("counts %i acknowledged writes per poll", async (writes, outcome) => {
    installDatabase({ players: 1, reviews: 1, playerWrites: writes, reviewWrites: writes });
    fetcher.mockImplementation(async (input) =>
      String(input).includes("appreviews") ? reviewResponse() : playerResponse(),
    );
    await run();
    const poll = expect.objectContaining({
      claimed: 1,
      attempted: 1,
      unavailable: 0,
      committed: writes,
      stop: "complete",
    });
    expect(console.info).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ outcome, players: poll, reviews: poll }),
    );
    const serialized = JSON.stringify(vi.mocked(console.info).mock.calls);
    expect(serialized).not.toContain(privateText);
    expect(serialized).not.toContain(String(appId));
    expect(serialized).not.toContain("steampowered.com");
  });

  it.each([
    [true, "provider_backoff"],
    [false, "budget_denied"],
  ] as const)(
    "reports a denied reservation with a visible block of %s",
    async (blocked, outcome) => {
      const database = installDatabase({ players: 2, permit: false, blocked });
      await run();
      expect(console.info).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          outcome,
          players: expect.objectContaining({ claimed: 0, attempted: 0, stop: outcome }),
        }),
      );
      expect(fetcher).not.toHaveBeenCalled();
      expect(database.reschedule).not.toHaveBeenCalled();
    },
  );

  it("records Steam's 429 after a good sample and reschedules only the unprocessed remainder", async () => {
    const database = installDatabase({ players: 2, playerWrites: 1 });
    fetcher.mockResolvedValueOnce(playerResponse()).mockResolvedValueOnce(
      new Response(privateText, {
        status: 429,
        headers: { "retry-after": "120" },
      }),
    );
    await run();
    expect(console.info).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        outcome: "provider_backoff",
        players: expect.objectContaining({ claimed: 2, attempted: 2, committed: 1 }),
      }),
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(database.block).toHaveBeenCalledExactlyOnceWith(120);
    expect(database.reschedule).toHaveBeenCalledExactlyOnceWith(true, true, [appId + 1]);
  });

  it("reports unavailable provider data alongside successful peer commits", async () => {
    installDatabase({ players: 1, reviews: 1 });
    fetcher.mockImplementation(async (input) =>
      String(input).includes("appreviews") ? reviewResponse() : new Response(privateText),
    );
    await run();
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        outcome: "partial_failure",
        players: expect.objectContaining({ unavailable: 1, committed: 0, failed: false }),
        reviews: expect.objectContaining({ committed: 1, failed: false }),
      }),
    );
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain(privateText);
  });

  it("reports a rejected write after the peer commits, then preserves the original rejection", async () => {
    const database = installDatabase({ players: 1, reviews: 1, playerWriteFails: true });
    fetcher.mockImplementation(async (input) =>
      String(input).includes("appreviews") ? reviewResponse() : playerResponse(),
    );
    await expect(run()).rejects.toThrow("Steam popularity refresh failed");
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        outcome: "partial_failure",
        invocation_id: invocationId,
        players: expect.objectContaining({ attempted: 1, committed: 0, failed: true }),
        reviews: expect.objectContaining({ committed: 1, failed: false }),
        pruned: 2,
      }),
    );
    expect(database.prune).toHaveBeenCalledTimes(1);
    expect(database.end).toHaveBeenCalledExactlyOnceWith({ timeout: 1 });
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain(privateText);
  });

  it("keeps a failed block check fail-closed and reports it as a failure", async () => {
    const database = installDatabase({ players: 1, blockCheckFails: true });
    await run();
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        outcome: "failed",
        players: expect.objectContaining({ claimed: 1, attempted: 0, stop: "block_check_failed" }),
      }),
    );
    expect(fetcher).not.toHaveBeenCalled();
    expect(database.block).not.toHaveBeenCalled();
    expect(database.reschedule).toHaveBeenCalledExactlyOnceWith(true, true, [appId]);
  });

  it("reports when the run window defers the claimed apps", async () => {
    const database = installDatabase({ players: 1 });
    let now = scheduledTime;
    vi.spyOn(Date, "now").mockImplementation(() => {
      now += 4 * 60_000;
      return now;
    });
    await run();
    expect(console.info).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        outcome: "run_window",
        players: expect.objectContaining({ claimed: 1, attempted: 0, committed: 0 }),
      }),
    );
    expect(fetcher).not.toHaveBeenCalled();
    expect(database.reschedule).toHaveBeenCalledExactlyOnceWith(true, true, [appId]);
  });

  it("stays silent when the cron or catalog flag is inactive", async () => {
    await handleSteamPopularityScheduled({ ...controller, cron: "0 0 * * *" }, env, invocationId);
    await handleSteamPopularityScheduled(
      controller,
      { ...env, IGDB_GAMES_ENABLED: "false" },
      invocationId,
    );
    expect(postgres).not.toHaveBeenCalled();
    expect(console.info).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
  });
});
