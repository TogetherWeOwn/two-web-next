// Frozen two-web CountsReader contract. Bot-owned views only; no migrations
// or writes here. The views live in the bot database (BOT_DB/BOT_DATABASE_URL),
// never in the web database: without a bot source the reads degrade to hidden.
// Each read degrades independently so ranks can survive a
// missing collector snapshot (and live counts can survive a missing ladder).
import postgres from "postgres";
import { twoMotionPollStaleAfter } from "../vendor/design-kit/tokens";
import { exceptionClass } from "./alerts";
import { botDatabaseUrl, databaseOptions } from "./db/connection";
import type { Env } from "./env";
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

export const UNAVAILABLE: Counts = { memberCount: null, onlineCount: null, ranks: [] };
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
  // Carbon's diff is absolute: far-future snapshots are stale too. Exactly
  // ten minutes is stale. Unlike legacy's "as of" display, this slice hides
  // stale numerals per the homepage acceptance criterion.
  if (!Number.isFinite(updatedAt) || Math.abs(now - updatedAt) >= COUNTS_FRESH_FOR_MS) {
    return { memberCount: null, onlineCount: null };
  }
  const memberCount = count(row?.human_member_count);
  return { memberCount, onlineCount: memberCount == null ? null : count(row?.online_count) };
}

// One settled entry per view bounds isolate memory and scopes cache reuse to
// the DB connection. Never share pending I/O: Workers can cancel it when the
// owning invocation ends, stranding later callers on an unresolved promise.
// Concurrent cold requests fill independently with their own read deadlines.
// Cache unavailable results too; there is no post-expiry stale fallback.
function cachedRead<T, Context = undefined>(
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
        await sql?.end({ timeout: 1 });
      }
    })().catch((err: unknown) => {
      // Class only (`queueExceptionClass` style): never the driver
      // message/URL, either of which may contain credentials.
      console.warn("Counts read unavailable", { key, exception: exceptionClass(err) });
      return fallback;
    });
    // Pending/abandoned fills do not disqualify usable completions. Only an
    // already-published newer snapshot prevents an older fill replacing it.
    if (fill > publishedFill) {
      publishedFill = fill;
      cache = { url, value, expiresAt: Date.now() + COUNTS_CACHE_TTL_MS };
    }
    return value;
  };
}

// The Ember home needs the observed timestamp even after the legacy reader
// hides stale numerals. Keep this projection separate from the frozen contract;
// failures and invalid/future timestamps are not evidence of a snapshot.
export type HomeCountsSnapshot = {
  memberCount: number;
  onlineCount: number | null;
  observedAt: string;
  stale: boolean;
};

type StoredHomeSnapshot = Omit<HomeCountsSnapshot, "stale">;

function homeSnapshot(row: Row | undefined, now: number): StoredHomeSnapshot | null {
  const raw = row?.counts_updated_at;
  // The view returns UTC ISO text; parsing a zone-free string would use local time.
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
    // Both projections capture the same settled row and fill-time clock.
    return { legacy: liveCounts(row, now), home: homeSnapshot(row, now) };
  },
);

function currentHomeSnapshot(snapshot: StoredHomeSnapshot | null): HomeCountsSnapshot | null {
  if (!snapshot) return null;
  const age = Date.now() - Date.parse(snapshot.observedAt);
  // Re-evaluate on every request, including cache hits and clock changes.
  if (age < 0) return null;
  return { ...snapshot, stale: age >= twoMotionPollStaleAfter };
}

export async function readHomeCountsSnapshot(env: Env): Promise<HomeCountsSnapshot | null> {
  return currentHomeSnapshot((await readLive(botDatabaseUrl(env))).home);
}

// The bot view already aggregates highest-rank-held counts. Bound the ladder,
// not the member population: never LIMIT member rows or substitute role totals.
// Normal data has five rungs; allow 20, with one sentinel to detect overflow.
// CASE keeps oversized text off the wire; inspect only 65 characters in SQL.
// Refuse the whole ladder on overflow/malformed text, never return a truncation.
export const RANK_ROW_CAP = 20;
export const RANK_TEXT_MAX_CHARS = 64;

const readRanks = cachedRead<Rank[]>("counts.ranks", [], async (sql) => {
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
  return rows.map((row) => {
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
});

export async function readCounts(env: Env): Promise<Counts> {
  const url = botDatabaseUrl(env); // Explicit local/dev URL, else Hyperdrive BOT_DB.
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
