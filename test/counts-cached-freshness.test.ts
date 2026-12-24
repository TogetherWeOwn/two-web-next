import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { FALLBACK_RANKS } from "../src/home-copy";

const state = vi.hoisted(() => ({
  live: [] as Record<string, unknown>[],
  ranks: [] as Record<string, unknown>[],
  liveError: null as Error | null,
  ranksError: null as Error | null,
  delayMs: 0,
  queries: [] as string[],
  liveQueries: 0,
  ranksQueries: 0,
}));
vi.mock("postgres", () => ({
  default: () => {
    const sql = async (parts: TemplateStringsArray) => {
      const query = parts.join("");
      state.queries.push(query);
      const live = query.includes("web_v1.live_counts");
      if (live) state.liveQueries++;
      else state.ranksQueries++;
      if (state.delayMs) await new Promise((resolve) => setTimeout(resolve, state.delayMs));
      const error = live ? state.liveError : state.ranksError;
      if (error) throw error;
      return (live ? state.live : state.ranks).map((row) => ({ ...row }));
    };
    sql.end = async () => {};
    return sql;
  },
}));

const NOW = Date.parse("2026-09-30T12:00:00Z");
const env = { BOT_DB: { connectionString: "postgres://fixture.test/counts" } } as Env;
let counts: typeof import("../src/counts");
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  Object.assign(state, {
    live: [{ human_member_count: "84", online_count: "12", counts_updated_at: new Date(NOW) }],
    ranks: [{ rank_key: "prospect", rank_label: "Prospect", member_count: "24" }],
    liveError: null,
    ranksError: null,
    delayMs: 0,
    queries: [],
    liveQueries: 0,
    ranksQueries: 0,
  });
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  counts = await import("../src/counts");
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("warm-cache freshness boundary", () => {
  it("shares the settled row across readers while each projection keeps its freshness rules", async () => {
    state.live[0]!.counts_updated_at = new Date(NOW - 299_999);
    await expect(counts.readCounts(env)).resolves.toMatchObject({ memberCount: 84 });
    await expect(counts.readKitHomeCounts(env, undefined)).resolves.toMatchObject({
      counts: { memberCount: 84 },
      countsSnapshot: { memberCount: 84, stale: false },
    });
    vi.setSystemTime(NOW + 1);
    await expect(counts.readKitHomeCounts(env, undefined)).resolves.toMatchObject({
      counts: { memberCount: 84 },
      countsSnapshot: { memberCount: 84, stale: true },
    });
    expect(state.liveQueries).toBe(1);
    expect(state.ranksQueries).toBe(1);

    const other = { ...env, BOT_DATABASE_URL: "postgres://fixture.test/other" };
    state.live[0]!.human_member_count = "55";
    await expect(counts.readKitHomeCounts(other, undefined)).resolves.toMatchObject({
      counts: { memberCount: 55 },
      countsSnapshot: { memberCount: 55, stale: true },
    });
    await expect(counts.readCounts(other)).resolves.toMatchObject({ memberCount: 55 });
    expect(state.liveQueries).toBe(2);
    expect(state.ranksQueries).toBe(2);
  });

  it("logs one live-counts query per cold fill for a valid request id only", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    await counts.readKitHomeCounts(env, "0123456789abcdef-CDG");
    await counts.readKitHomeCounts(env, "0123456789abcdef-CDG");
    expect(state.liveQueries).toBe(1);
    expect(info).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(info.mock.calls[0]?.[0]))).toMatchObject({
      event: "home_live_counts_query",
      route: "/",
      request_id: "0123456789abcdef-CDG",
    });

    info.mockClear();
    const other = { ...env, BOT_DATABASE_URL: "postgres://fixture.test/other" };
    await counts.readKitHomeCounts(other, "not a safe id\n");
    expect(state.liveQueries).toBe(2);
    expect(info).not.toHaveBeenCalled();
  });

  it("pins a fresh classification past the age threshold until TTL expiry", async () => {
    state.live[0]!.counts_updated_at = new Date(NOW - 599_000);
    expect((await counts.readCounts(env)).memberCount).toBe(84);
    expect(state.liveQueries).toBe(1);
    vi.setSystemTime(NOW + 59_999);
    expect((await counts.readCounts(env)).memberCount).toBe(84);
    expect(state.liveQueries).toBe(1);
    vi.setSystemTime(NOW + 60_000);
    expect((await counts.readCounts(env)).memberCount).toBeNull();
    expect(state.liveQueries).toBe(2);
    expect((await counts.readCounts(env)).memberCount).toBeNull();
    expect(state.liveQueries).toBe(2);
  });

  it("pins a stale classification for a future-dated snapshot until TTL expiry", async () => {
    state.live[0]!.counts_updated_at = new Date(NOW + 600_001);
    expect((await counts.readCounts(env)).memberCount).toBeNull();
    expect(state.liveQueries).toBe(1);
    vi.setSystemTime(NOW + 59_999);
    expect((await counts.readCounts(env)).memberCount).toBeNull();
    expect(state.liveQueries).toBe(1);
    vi.setSystemTime(NOW + 60_000);
    expect((await counts.readCounts(env)).memberCount).toBe(84);
    expect(state.liveQueries).toBe(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps live and rank outcomes isolated across the shared TTL boundary", async () => {
    state.liveError = new Error("live view unavailable");
    expect(await counts.readCounts(env)).toMatchObject({
      memberCount: null,
      ranks: [
        { key: "prospect", label: "Prospect", memberCount: 24 },
        { key: "member", label: "Member", memberCount: null },
      ],
    });
    expect(warn).toHaveBeenCalledExactlyOnceWith("Counts read unavailable", {
      key: "counts.live",
      exception: "Error",
    });
    state.liveError = null;
    state.live[0]!.human_member_count = "55";
    state.ranksError = new Error("rank view unavailable");
    vi.setSystemTime(NOW + 59_999);
    expect(await counts.readCounts(env)).toMatchObject({
      memberCount: null,
      ranks: [{ memberCount: 24 }, { memberCount: null }],
    });
    expect(state.liveQueries).toBe(1);
    expect(state.ranksQueries).toBe(1);
    vi.setSystemTime(NOW + 60_000);
    expect(await counts.readCounts(env)).toMatchObject({ memberCount: 55, ranks: FALLBACK_RANKS });
    expect(state.liveQueries).toBe(2);
    expect(state.ranksQueries).toBe(2);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenLastCalledWith("Counts read unavailable", {
      key: "counts.ranks",
      exception: "Error",
    });
  });
});
