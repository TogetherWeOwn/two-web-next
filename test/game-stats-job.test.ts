import postgres from "postgres";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JobsEnv } from "../src/env";
import { handleGameStatsScheduled } from "../src/games/game-stats-job";
import { PRUNE_CRON, RECONCILE_CRON } from "../src/jobs/constants";

vi.mock("postgres", () => ({ default: vi.fn() }));

const controller = {
  cron: RECONCILE_CRON,
  scheduledTime: Date.UTC(2026, 11, 5),
  noRetry: vi.fn(),
};
const env = {
  DATABASE_URL: "postgres://fixture.invalid/test",
  IGDB_GAMES_ENABLED: "true",
} as JobsEnv;

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(postgres).mockReset();
  controller.noRetry.mockClear();
});

describe("scheduled Community game stats", () => {
  it("does not start or report a refresh when disabled or on another cron", async () => {
    const info = vi.spyOn(console, "info");
    const warn = vi.spyOn(console, "warn");
    await handleGameStatsScheduled(controller, { ...env, IGDB_GAMES_ENABLED: "false" });
    await handleGameStatsScheduled({ ...controller, cron: PRUNE_CRON }, env);
    expect(postgres).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps a confirmed commit when client cleanup rejects", async () => {
    let acknowledgeCommit!: (wroteRows: boolean) => void;
    const commit = new Promise<boolean>((resolve) => {
      acknowledgeCommit = resolve;
    });
    const cleanupError = new Error("private fixture connection details");
    const end = vi.fn().mockRejectedValue(cleanupError);
    vi.mocked(postgres).mockReturnValue({
      begin: () => commit,
      end,
    } as unknown as postgres.Sql);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const running = handleGameStatsScheduled(controller, env);
    expect(info).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    const rejection = expect(running).rejects.toBe(cleanupError);
    acknowledgeCommit(true);
    await rejection;

    expect(end).toHaveBeenCalledExactlyOnceWith({ timeout: 1 });
    expect(info).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(warn.mock.calls[0]![0])).toEqual({
      event: "game_stats.refresh",
      run_id: expect.any(String),
      scheduled_time_ms: controller.scheduledTime,
      outcome: "committed",
      duration_ms: expect.any(Number),
      failure_phase: "cleanup",
    });
    expect(controller.noRetry).not.toHaveBeenCalled();
  });

  it("preserves the original transaction rejection even if logging fails", async () => {
    const transactionError = new Error("private fixture SQL detail");
    const begin = vi.fn().mockRejectedValue(transactionError);
    const end = vi.fn().mockResolvedValue(undefined);
    vi.mocked(postgres).mockReturnValue({ begin, end } as unknown as postgres.Sql);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {
      throw new Error("fixture log sink failed");
    });

    await expect(handleGameStatsScheduled(controller, env)).rejects.toBe(transactionError);
    expect(begin).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledExactlyOnceWith({ timeout: 1 });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
