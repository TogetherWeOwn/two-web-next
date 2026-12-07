import postgres from "postgres";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobsEnv } from "../src/env";
import { fetchStorePrices } from "../src/games/deal-feeds";
import { type DealStore, recordStorePrices, type StorePrice } from "../src/games/deal-prices";
import { handleDealsScheduled } from "../src/games/deals-job";
import jobsWorker from "../src/jobs-worker";
import { PRUNE_CRON, RECONCILE_CRON } from "../src/jobs/constants";
import { handleScheduled } from "../src/jobs/worker";

vi.mock("postgres", () => ({ default: vi.fn() }));
vi.mock(import("../src/games/deal-feeds"), () => ({ fetchStorePrices: vi.fn() }));
vi.mock(import("../src/games/deal-prices"), async (original) => ({
  ...(await original()),
  recordStorePrices: vi.fn(),
}));
vi.mock(import("../src/jobs/worker"), () => ({ handleScheduled: vi.fn(), handleQueue: vi.fn() }));

const scheduledTime = Date.parse("2026-12-01T10:00:00Z");
const sha = "0123456789abcdef0123456789abcdef01234567";
const env = {
  DATABASE_URL: "postgres://fixture.invalid/deals",
  DEALS_HUB_ENABLED: "true",
  CF_VERSION_METADATA: { tag: `${sha}-12-1` },
} as JobsEnv;
const controller = { cron: RECONCILE_CRON, scheduledTime, noRetry: vi.fn() };
const end = vi.fn();
const selectStores = vi.fn();
const storePrice: StorePrice = {
  offerKey: "fixture-offer",
  igdbId: 123,
  priceMinor: 999,
  productUrl: "https://fixture.invalid/offer",
  affiliateUrl: "https://fixture.invalid/affiliate",
  discounted: true,
  validUntil: new Date(scheduledTime + 1_800_000),
};
const unsafeDetail = "fixture-provider-detail " + storePrice.affiliateUrl;

function dbWithStores(...stores: string[]) {
  selectStores.mockResolvedValue(stores.map((store_key) => ({ store_key })));
}

async function runCron() {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(work: Promise<unknown>) {
      pending.push(work);
    },
  } as unknown as ExecutionContext;
  await jobsWorker.scheduled(controller, env, ctx);
  await Promise.all(pending);
}

beforeEach(() => {
  vi.resetAllMocks();
  const db = Object.assign(
    (first: unknown) => {
      // postgres also uses the client to bind an array in the IN clause.
      if (Array.isArray(first) && !("raw" in first)) return first;
      return selectStores();
    },
    { end },
  );
  vi.mocked(postgres).mockReturnValue(db as unknown as postgres.Sql);
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => vi.restoreAllMocks());

function dealsInfoCalls() {
  return vi.mocked(console.info).mock.calls.filter(([record]) => {
    return record?.event === "deals.sync.store" || record?.event === "deals.sync.run";
  });
}

function assertRecords(
  outcome: string,
  stores: readonly [DealStore, string, number, number][],
  totals: { fetched: number; committed: number; stores_committed: number; stores_failed: number },
) {
  const calls = dealsInfoCalls();
  const summary = calls.at(-1)?.[0];
  // Anchor the store lines to the same run as the summary.
  const runId: unknown = summary?.run_id;
  expect(runId).toMatch(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  expect(calls).toEqual([
    ...stores.map(([store, status, fetched, committed]) => [
      { event: "deals.sync.store", run_id: runId, store, outcome: status, fetched, committed },
    ]),
    [
      {
        event: "deals.sync.run",
        run_id: runId,
        scheduled_time: scheduledTime,
        outcome,
        stores_configured: stores.length,
        ...totals,
        build_sha: sha,
        release: sha,
      },
    ],
  ]);
  return runId;
}

describe("official-store price sync cron", () => {
  it("reports prices committed by each enabled allowlisted store", async () => {
    dbWithStores("steam", "fixture-unknown-store", "2game", "steam");
    vi.mocked(fetchStorePrices).mockResolvedValue([storePrice, storePrice]);
    vi.mocked(recordStorePrices).mockResolvedValueOnce(1).mockResolvedValueOnce(2);

    await runCron();

    assertRecords(
      "committed",
      [
        ["steam", "committed", 2, 1],
        ["2game", "committed", 2, 2],
      ],
      {
        fetched: 4,
        committed: 3,
        stores_committed: 2,
        stores_failed: 0,
      },
    );
    expect(fetchStorePrices).toHaveBeenCalledTimes(2);
    expect(recordStorePrices).toHaveBeenCalledWith(
      expect.anything(),
      "steam",
      new Date(scheduledTime),
      [storePrice, storePrice],
    );
    expect(console.warn).not.toHaveBeenCalled();
    expect(end).toHaveBeenCalledExactlyOnceWith({ timeout: 1 });
  });

  it("reports empty feeds, zero accepted writes, and zero enabled stores", async () => {
    dbWithStores("steam", "2game");
    vi.mocked(fetchStorePrices).mockResolvedValueOnce([]).mockResolvedValueOnce([storePrice]);
    vi.mocked(recordStorePrices).mockResolvedValue(0);

    await runCron();

    const first = assertRecords(
      "empty",
      [
        ["steam", "empty", 0, 0],
        ["2game", "empty", 1, 0],
      ],
      {
        fetched: 1,
        committed: 0,
        stores_committed: 0,
        stores_failed: 0,
      },
    );
    vi.mocked(console.info).mockClear();
    dbWithStores();

    await runCron();

    const second = assertRecords("empty", [], {
      fetched: 0,
      committed: 0,
      stores_committed: 0,
      stores_failed: 0,
    });
    expect(second).not.toBe(first);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("settles healthy stores and reports a partial failure through the existing catalog boundary", async () => {
    dbWithStores("humble-bundle", "steam", "2game");
    vi.mocked(fetchStorePrices)
      .mockRejectedValueOnce(new Error(unsafeDetail))
      .mockResolvedValue([storePrice]);
    vi.mocked(recordStorePrices)
      .mockResolvedValueOnce(1)
      .mockRejectedValueOnce(new Error(unsafeDetail));

    await runCron();

    assertRecords(
      "partial_failure",
      [
        ["humble-bundle", "failed", 0, 0],
        ["steam", "committed", 1, 1],
        ["2game", "failed", 1, 0],
      ],
      { fetched: 2, committed: 1, stores_committed: 1, stores_failed: 2 },
    );
    expect(console.warn).toHaveBeenCalledExactlyOnceWith("Catalog job failed.", {
      job: "deals",
      exception: "Error",
    });
    expect(handleScheduled).toHaveBeenCalledExactlyOnceWith(controller, env);
    expect(controller.noRetry).not.toHaveBeenCalled();
    expect(end).toHaveBeenCalledExactlyOnceWith({ timeout: 1 });
  });

  it("reports an all-failed run and retains the sanitized rejection", async () => {
    dbWithStores("steam", "2game");
    vi.mocked(fetchStorePrices).mockRejectedValue(new Error(unsafeDetail));

    await expect(handleDealsScheduled(controller, env)).rejects.toThrow(
      /^Deals sync failed for steam, 2game$/,
    );

    assertRecords(
      "all_failed",
      [
        ["steam", "failed", 0, 0],
        ["2game", "failed", 0, 0],
      ],
      {
        fetched: 0,
        committed: 0,
        stores_committed: 0,
        stores_failed: 2,
      },
    );
    expect(recordStorePrices).not.toHaveBeenCalled();
    expect(end).toHaveBeenCalledExactlyOnceWith({ timeout: 1 });
  });

  it("retries outcomes at warn level and preserves sync behavior when logging throws", async () => {
    dbWithStores("steam");
    vi.mocked(fetchStorePrices)
      .mockResolvedValueOnce([storePrice])
      .mockRejectedValueOnce(new Error(unsafeDetail));
    vi.mocked(recordStorePrices).mockResolvedValue(1);
    vi.mocked(console.info).mockImplementation(() => {
      throw new Error("fixture logger failure");
    });

    await expect(handleDealsScheduled(controller, env)).resolves.toBeUndefined();
    expect(vi.mocked(console.warn).mock.calls).toEqual(vi.mocked(console.info).mock.calls);
    expect(console.warn).toHaveBeenCalledTimes(2);

    vi.mocked(console.warn).mockImplementation(() => {
      throw new Error("fixture fallback logger failure");
    });
    await expect(handleDealsScheduled(controller, env)).rejects.toThrow(
      /^Deals sync failed for steam$/,
    );
    expect(vi.mocked(console.warn).mock.calls).toEqual(vi.mocked(console.info).mock.calls);
    expect(console.warn).toHaveBeenCalledTimes(4);
    expect(end).toHaveBeenCalledTimes(2);
  });

  it("skips other crons and disabled syncs without reporting empty inventory", async () => {
    await handleDealsScheduled({ ...controller, cron: PRUNE_CRON }, env);
    await handleDealsScheduled(controller, { ...env, DEALS_HUB_ENABLED: "false" });

    expect(postgres).not.toHaveBeenCalled();
    expect(console.info).not.toHaveBeenCalled();
  });

  it("keeps setup failures distinct from empty inventory", async () => {
    selectStores.mockRejectedValue(new Error(unsafeDetail));

    await runCron();

    expect(dealsInfoCalls()).toEqual([]);
    expect(console.warn).toHaveBeenCalledExactlyOnceWith("Catalog job failed.", {
      job: "deals",
      exception: "Error",
    });
    expect(end).toHaveBeenCalledExactlyOnceWith({ timeout: 1 });
  });
});
