import { sql as query } from "drizzle-orm";
import postgres from "postgres";
import { z } from "zod";
import type { Db } from "../db";
import {
  databaseOptions,
  databaseUrl,
  PER_REQUEST_STATEMENT_TIMEOUT_LOCAL,
} from "../db/connection";
import type { JobsEnv } from "../env";
import { RECONCILE_CRON } from "../jobs/constants";
import { steamText } from "../steam/provider";

export const GAME_STAT_SCOPE_LABELS = { global: "Global", community: "Community" } as const;

// Global ranks use worldwide public sources only, never member data. Chart ranks
// are Steam's own positions; catalog ranks order our catalog by a public metric.
export const GLOBAL_RANK_SOURCES = {
  rank_steam_most_played: {
    label: "Steam Most Played",
    source: "Steam Charts",
    url: "https://store.steampowered.com/charts/mostplayed",
  },
  rank_steam_top_sellers: {
    label: "Steam Top Sellers",
    source: "Steam Charts",
    url: "https://store.steampowered.com/charts/topselling/global",
  },
  // Steam publishes no worldwide wishlist chart, so this one names its storefront.
  rank_steam_most_wishlisted: {
    label: "Steam Most Wishlisted (US store)",
    source: "Steam Store",
    url: "https://store.steampowered.com/search/?filter=popularwishlist&cc=US",
  },
  rank_steam_peak_players: {
    label: "Peak Steam players in the last 24 hours, among our games",
    source: "Steam Web API",
    url: "https://partner.steamgames.com/doc/webapi/ISteamUserStats#GetNumberOfCurrentPlayers",
  },
  rank_igdb_popularity: {
    label: "IGDB visit popularity, among our games",
    source: "IGDB",
    url: "https://www.igdb.com/",
  },
} as const;

export type GlobalRankKey = keyof typeof GLOBAL_RANK_SOURCES;
type ChartKey = "rank_steam_most_played" | "rank_steam_top_sellers" | "rank_steam_most_wishlisted";
type ChartEntry = { app_id: number; rank: number };

const MAX_CHART_BYTES = 512 * 1024;
const appId = z.number().int().min(1).max(4_294_967_295);
const position = z.number().int().min(1).max(1_000);
const chartRanks = z.object({
  response: z.object({ ranks: z.array(z.object({ appid: appId, rank: position })).max(1_000) }),
});
const STEAM_APP_CAPSULE = /^https:\/\/[^/?#]+\/(?:[^?#]*\/)?steam\/apps\/(\d+)\//;
const wishlist = z.object({ items: z.array(z.object({ logo: z.string() })).max(1_000) });
const CHARTS: Record<ChartKey, { url: string; parse: (body: unknown) => ChartEntry[] | null }> = {
  rank_steam_most_played: {
    url: "https://api.steampowered.com/ISteamChartsService/GetMostPlayedGames/v1/",
    parse: fromRanks,
  },
  rank_steam_top_sellers: {
    // A context country without a top-level country selects the global chart.
    url: `https://api.steampowered.com/IStoreTopSellersService/GetWeeklyTopSellers/v1/?input_json=${encodeURIComponent('{"context":{"country_code":"US"},"page_start":0,"page_count":100}')}`,
    parse: fromRanks,
  },
  rank_steam_most_wishlisted: {
    url: "https://store.steampowered.com/search/results/?filter=popularwishlist&json=1&count=100&cc=US",
    parse(body) {
      const parsed = wishlist.safeParse(body);
      if (!parsed.success) return null;
      // Bundles and packages have no app capsule path and keep their position.
      return parsed.data.items.flatMap(({ logo }, index) => {
        const id = appId.safeParse(Number(STEAM_APP_CAPSULE.exec(logo)?.[1]));
        return id.success ? [{ app_id: id.data, rank: index + 1 }] : [];
      });
    },
  },
};

function fromRanks(body: unknown) {
  const parsed = chartRanks.safeParse(body);
  return parsed.success
    ? parsed.data.response.ranks.map(({ appid, rank }) => ({ app_id: appid, rank }))
    : null;
}

export async function fetchSteamChart(chart: ChartKey, fetcher: typeof fetch = fetch) {
  const text = await steamText(CHARTS[chart].url, {}, MAX_CHART_BYTES, fetcher);
  if (text === null) return null;
  try {
    const entries = CHARTS[chart].parse(JSON.parse(text));
    if (!entries?.length) return null;
    // Keep each app's best position so one upsert never touches a row twice.
    const best = new Map<number, ChartEntry>();
    for (const entry of entries) {
      const seen = best.get(entry.app_id);
      if (!seen || entry.rank < seen.rank) best.set(entry.app_id, entry);
    }
    return [...best.values()];
  } catch {
    return null;
  }
}

// Each chart refreshes once a day. Unranked catalog games get a NULL row, so the
// rows themselves mark the chart fresh.
async function refreshCharts(tx: postgres.TransactionSql, fetcher: typeof fetch) {
  // A chart is due when any eligible game lacks a row from the last 24 hours for
  // its current Steam app, so new or remapped games join on the next run.
  const due = await tx<{ metric: ChartKey }[]>`
    SELECT chart.metric FROM (VALUES ('rank_steam_most_played'), ('rank_steam_top_sellers'),
      ('rank_steam_most_wishlisted')) AS chart(metric)
    WHERE EXISTS (SELECT 1 FROM games game
      WHERE game.allowlisted AND game.steam_app_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM game_member_stats stat WHERE stat.igdb_id = game.igdb_id
          AND stat.scope = 'global' AND stat.metric = chart.metric
          AND stat.source_app_id = game.steam_app_id
          AND stat.observed_at > now() - interval '24 hours'))`;
  for (const { metric } of due) {
    const entries = await fetchSteamChart(metric, fetcher);
    if (!entries) continue;
    await tx`
        INSERT INTO game_member_stats (igdb_id, scope, metric, value, source_app_id, observed_at, valid_until)
        SELECT game.igdb_id, 'global', ${metric}, chart.rank, game.steam_app_id,
          clock_timestamp(), clock_timestamp() + interval '26 hours'
        FROM games game LEFT JOIN jsonb_to_recordset(${JSON.stringify(entries)}::text::jsonb)
          AS chart(app_id bigint, rank int) ON chart.app_id = game.steam_app_id
        WHERE game.allowlisted AND game.steam_app_id IS NOT NULL
        ON CONFLICT (igdb_id, scope, metric) DO UPDATE SET value = excluded.value,
          source_app_id = excluded.source_app_id, observed_at = excluded.observed_at,
          valid_until = excluded.valid_until`;
  }
}

// Hourly catalog ranks from our worldwide Steam player samples and cached IGDB popularity.
async function refreshCatalogRanks(tx: postgres.TransactionSql) {
  await tx`
      WITH scores AS (
        SELECT game.igdb_id, game.steam_app_id, (
          SELECT max(players) FROM game_steam_player_samples sample
          WHERE sample.app_id = game.steam_app_id AND sample.observed_at > now() - interval '24 hours'
        )::numeric AS players, (
          SELECT max((item->>'value')::numeric) FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(game.details->'popularity') = 'array'
              THEN game.details->'popularity' ELSE '[]' END) item
          WHERE item->>'type' = '1' AND jsonb_typeof(item->'value') = 'number'
        ) AS igdb
        FROM games game WHERE game.allowlisted AND NOT EXISTS (
          SELECT 1 FROM game_member_stats WHERE scope = 'global'
            AND metric = 'rank_steam_peak_players' AND observed_at > now() - interval '1 hour')
      ), metrics AS (
        SELECT igdb_id, metric, source_app_id, score FROM scores CROSS JOIN LATERAL (VALUES
          ('rank_steam_peak_players', steam_app_id, players),
          ('rank_igdb_popularity', NULL::bigint, igdb)
        ) ranked(metric, source_app_id, score)
      )
      INSERT INTO game_member_stats (igdb_id, scope, metric, value, source_app_id, observed_at, valid_until)
      SELECT igdb_id, 'global', metric, CASE WHEN score > 0 THEN
          rank() OVER (PARTITION BY metric, score > 0 ORDER BY score DESC) END,
        source_app_id, now(), now() + interval '2 hours'
      FROM metrics
      ON CONFLICT (igdb_id, scope, metric) DO UPDATE SET value = excluded.value,
        source_app_id = excluded.source_app_id, observed_at = excluded.observed_at,
        valid_until = excluded.valid_until`;
}

// One run at a time: the transaction lock spans the freshness checks, the chart
// fetches (at most three, 5 s each) and the writes, so overlapping runs skip.
export async function refreshGlobalRanks(sql: postgres.Sql, fetcher: typeof fetch = fetch) {
  await sql.begin(async (tx) => {
    const [lock] = await tx<{ got: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(hashtextextended('game-global-ranks', 0)) AS got`;
    if (!lock?.got) return;
    await tx.unsafe(PER_REQUEST_STATEMENT_TIMEOUT_LOCAL);
    await refreshCatalogRanks(tx);
    await refreshCharts(tx, fetcher);
  });
}

export async function handleGlobalRanksScheduled(controller: ScheduledController, env: JobsEnv) {
  if (controller.cron !== RECONCILE_CRON || env.GAME_RANKS_ENABLED !== "true") return;
  const url = databaseUrl(env) || env.HYPERDRIVE?.connectionString;
  if (!url) throw new Error("Global ranks sync is missing DB configuration");
  const sql = postgres(url, databaseOptions);
  try {
    await refreshGlobalRanks(sql);
  } finally {
    await sql.end({ timeout: 1 });
  }
}

type RankScope = keyof typeof GAME_STAT_SCOPE_LABELS;
type RankSources = Record<string, { label: string; source: string; url?: string }>;
type RankRow = { scope: RankScope; metric: string; rank: string; observed_at: string };

export type GameRank<Sources extends RankSources> = Sources[keyof Sources] & {
  key: keyof Sources & string;
  rank: number;
  observedAt: string;
};

export type GlobalRank = GameRank<typeof GLOBAL_RANK_SOURCES>;

// Each scope keeps its own current metrics. Ranks for a previous Steam app are hidden.
export async function readGameRankRows(
  db: Db,
  igdbId: number,
  scopes: readonly [RankScope, ...RankScope[]],
) {
  const scopeParams = query.join(
    scopes.map((scope) => query`${scope}`),
    query`, `,
  );
  return db.execute<RankRow>(query`
    SELECT stat.scope, stat.metric, stat.value::text AS rank, stat.observed_at
    FROM game_member_stats stat JOIN games game USING (igdb_id)
    WHERE stat.igdb_id = ${igdbId} AND stat.scope IN (${scopeParams}) AND stat.value IS NOT NULL
      AND stat.metric LIKE 'rank\\_%' AND stat.valid_until > now() AND game.allowlisted
      AND (stat.source_app_id IS NULL OR stat.source_app_id = game.steam_app_id)
    ORDER BY stat.metric`);
}

export function gameRanksForScope<Sources extends RankSources>(
  rows: readonly RankRow[],
  scope: RankScope,
  sources: Sources,
): GameRank<Sources>[] {
  return rows.flatMap((row) =>
    row.scope === scope && Object.hasOwn(sources, row.metric)
      ? [
          {
            key: row.metric,
            ...sources[row.metric],
            rank: Number(row.rank),
            observedAt: new Date(row.observed_at).toISOString(),
          } as GameRank<Sources>,
        ]
      : [],
  );
}

export async function readGameRanks<Sources extends RankSources>(
  db: Db,
  igdbId: number,
  scope: RankScope,
  sources: Sources,
): Promise<GameRank<Sources>[]> {
  return gameRanksForScope(await readGameRankRows(db, igdbId, [scope]), scope, sources);
}

export function readGlobalRanks(db: Db, igdbId: number): Promise<GlobalRank[]> {
  return readGameRanks(db, igdbId, "global", GLOBAL_RANK_SOURCES);
}
