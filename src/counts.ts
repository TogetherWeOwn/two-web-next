import postgres from "postgres";
import { twoMotionPollStaleAfter } from "../vendor/design-kit/tokens";
import { exceptionClass } from "./alerts";
import type { LiveReading } from "./discord-live/hub";
import { botDatabaseUrl, closeClientOrThrow, databaseOptions } from "./db/connection";
import type { Env } from "./env";
import { FALLBACK_RANKS } from "./home-copy";
import { safeRequestId } from "./http/request-log";
import { releaseFields } from "./release-tag";

export type Rank = {
  key: string;
  label: string;
  memberCount: number | null;
};

export type Counts = {
  memberCount: number | null;
  onlineCount: number | null;
  ranks: Rank[];
};

type LiveCounts = Pick<Counts, "memberCount" | "onlineCount">;
type Row = Record<string, unknown>;

export const UNAVAILABLE: Counts = { memberCount: null, onlineCount: null, ranks: FALLBACK_RANKS };
export const COUNTS_CACHE_TTL_MS = 60_000;
export const COUNTS_FRESH_FOR_MS = 10 * 60_000;
export const COUNTS_READ_TIMEOUT_MS = 2_000;

function count(value: unknown): number | null {
  if (value == null || value === "") return null;
  if (typeof value !== "number" && (typeof value !== "string" || !/^\d+$/.test(value))) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function liveCounts(row: Row | undefined, now: number): LiveCounts {
  const raw = row?.counts_updated_at;
  const updatedAt =
    raw instanceof Date
      ? raw.getTime()
      : typeof raw === "string" && raw.trim()
        ? Date.parse(raw)
        : NaN;
  if (!Number.isFinite(updatedAt) || Math.abs(now - updatedAt) >= COUNTS_FRESH_FOR_MS) {
    return { memberCount: null, onlineCount: null };
  }
  const memberCount = count(row?.human_member_count);
  return { memberCount, onlineCount: memberCount == null ? null : count(row?.online_count) };
}

export function cachedRead<T, Context = undefined>(
  key: string,
  fallback: T,
  read: (sql: postgres.Sql, context: Context | undefined) => Promise<T>,
) {
  let cache: { url: string; value: T; expiresAt: number } | undefined;
  let nextFill = 0;
  let publishedFill = 0;
  return async (url: string | undefined, context?: Context): Promise<T> => {
    if (!url) return fallback;
    if (cache?.url === url && Date.now() < cache.expiresAt) return cache.value;
    const fill = ++nextFill;
    const value = await (async () => {
      let sql: postgres.Sql | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        sql = postgres(url, { ...databaseOptions, connect_timeout: 2 });
        return await Promise.race([
          read(sql, context),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("CountsReadTimeout")),
              COUNTS_READ_TIMEOUT_MS,
            );
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        // Explicit closure matters at the edge; Hyperdrive owns the upstream
        // pool. Force shutdown after a second if a query/connection is stuck.
        await closeClientOrThrow(sql, 1);
      }
    })().catch((err: unknown) => {
      console.warn("Counts read unavailable", { key, exception: exceptionClass(err) });
      return fallback;
    });
    if (fill > publishedFill) {
      publishedFill = fill;
      cache = { url, value, expiresAt: Date.now() + COUNTS_CACHE_TTL_MS };
    }
    return value;
  };
}

export type HomeCountsSnapshot = {
  memberCount: number;
  onlineCount: number | null;
  observedAt: string;
  stale: boolean;
};

type StoredHomeSnapshot = Omit<HomeCountsSnapshot, "stale">;

function homeSnapshot(row: Row | undefined, now: number): StoredHomeSnapshot | null {
  const raw = row?.counts_updated_at;
  const updatedAt =
    raw instanceof Date
      ? raw.getTime()
      : typeof raw === "string" &&
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|\+00:00)$/.test(raw)
        ? Date.parse(raw)
        : NaN;
  const memberCount = count(row?.human_member_count);
  if (!Number.isFinite(updatedAt) || updatedAt > now || memberCount === null) return null;
  return {
    memberCount,
    onlineCount: count(row?.online_count),
    observedAt: new Date(updatedAt).toISOString(),
  };
}

type LiveRead = { legacy: LiveCounts; home: StoredHomeSnapshot | null };
type HomeReadLog = { requestId: string; version: Env["CF_VERSION_METADATA"] };

const readLive = cachedRead<LiveRead, HomeReadLog>(
  "counts.live",
  { legacy: { memberCount: null, onlineCount: null }, home: null },
  async (sql, log) => {
    const start = Date.now();
    const [row] = await sql<Row[]>`
      SELECT human_member_count, online_count, counts_updated_at
      FROM web_v1.live_counts LIMIT 1
    `;
    const now = Date.now();
    if (log) {
      console.info(
        JSON.stringify({
          event: "home_live_counts_query",
          route: "/",
          request_id: log.requestId,
          duration_ms: now - start,
          ...releaseFields(log.version),
        }),
      );
    }
    return { legacy: liveCounts(row, now), home: homeSnapshot(row, now) };
  },
);

function currentHomeSnapshot(snapshot: StoredHomeSnapshot | null): HomeCountsSnapshot | null {
  if (!snapshot) return null;
  const age = Date.now() - Date.parse(snapshot.observedAt);
  if (age < 0) return null;
  return { ...snapshot, stale: age >= twoMotionPollStaleAfter };
}

export async function readHomeCountsSnapshot(env: Env): Promise<HomeCountsSnapshot | null> {
  return currentHomeSnapshot((await readLive(botDatabaseUrl(env))).home);
}

export const RANK_ROW_CAP = 20;
export const RANK_TEXT_MAX_CHARS = 64;

const readRanks = cachedRead<Rank[]>("counts.ranks", FALLBACK_RANKS, async (sql) => {
  const rows = await sql<Row[]>`
    SELECT
      CASE WHEN length(substring(rank_key FROM 1 FOR 65)) <= 64
           THEN rank_key END AS rank_key,
      CASE WHEN length(substring(rank_label FROM 1 FOR 65)) <= 64
           THEN rank_label END AS rank_label,
      member_count
    FROM web_v1.rank_counts ORDER BY rank_order LIMIT 21
  `;
  if (rows.length > RANK_ROW_CAP) throw new Error("RankCountsOverCap");
  const ranks = rows.map((row) => {
    const key = row.rank_key;
    const label = row.rank_label;
    if (
      typeof key !== "string" ||
      typeof label !== "string" ||
      [...key].length > RANK_TEXT_MAX_CHARS ||
      [...label].length > RANK_TEXT_MAX_CHARS
    ) {
      throw new Error("RankCountsOversized");
    }
    return { key, label, memberCount: count(row.member_count) };
  });
  // The bot may still send retired ranks; only this ladder is public.
  return FALLBACK_RANKS.map((rank) => ranks.find(({ key }) => key === rank.key) ?? rank);
});

export async function readCounts(env: Env): Promise<Counts> {
  const url = botDatabaseUrl(env);
  const [live, ranks] = await Promise.all([readLive(url), readRanks(url)]);
  return { ...live.legacy, ranks };
}

export async function readKitHomeCounts(env: Env, requestId: string | undefined) {
  const url = botDatabaseUrl(env);
  const safeId = safeRequestId(requestId);
  const [live, ranks] = await Promise.all([
    readLive(
      url,
      safeId ? { requestId: safeId, version: env.CF_VERSION_METADATA } : undefined,
    ).then(({ legacy, home }) => ({ legacy, countsSnapshot: currentHomeSnapshot(home) })),
    readRanks(url),
  ]);
  return { counts: { ...live.legacy, ranks }, countsSnapshot: live.countsSnapshot };
}

type HomeCounts = Awaited<ReturnType<typeof readKitHomeCounts>>;

/** Prefer the live numbers. One that the bot does not know now keeps its stored value. */
export function withLiveCounts(stored: HomeCounts, live: LiveReading | null): HomeCounts {
  const counts = live?.facts?.counts;
  if (!live?.facts || !counts || counts.members === null) return stored;
  return {
    counts: {
      memberCount: counts.members,
      onlineCount: counts.online ?? stored.counts.onlineCount,
      ranks: stored.counts.ranks.map((rank) => ({
        ...rank,
        memberCount: counts.ranks?.[rank.key] ?? rank.memberCount,
      })),
    },
    countsSnapshot: {
      memberCount: counts.members,
      onlineCount: counts.online ?? stored.countsSnapshot?.onlineCount ?? null,
      observedAt: new Date(Date.now() - live.ageMs).toISOString(),
      stale: live.freshness === "frozen",
    },
  };
}
