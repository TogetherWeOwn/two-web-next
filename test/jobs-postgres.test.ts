// route-inventory: PATCH /admin/affiliate-programs/:store
import { createHash } from "node:crypto";
import { SQL, type SQLWrapper, sql as query } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import * as adminSchema from "../src/db/admin-schema";
import { databaseOptions, installPerRequestStatementBound } from "../src/db/connection";
import * as schema from "../src/db/schema";
import { listGameUpcoming } from "../src/events/reads";
import {
  GAMES_INDEX_PAGE_SIZE,
  GAMES_RANK_SORTS,
  type GamesIndexSort,
  hasGamesIndexMatch,
  listGamesIndex,
} from "../src/games/browse";
import { accountGameLists } from "../src/games/account-lists";
import { GAMES_PRESETS, type GamesFilters } from "../src/games/browse-filters";
import {
  type CardOffer,
  type DealStoreSlug,
  gameCardOffers,
  listPublishedGameThemes,
  loadCatalogDeals,
  loadCatalogGame,
  loadCatalogStoreDeals,
  loadDiscoveryOffers,
  loadSponsoredDeal,
  lowestVerifiedUsdPrice,
  relatedGames,
} from "../src/games/catalog";
import { type CommunityCounts, communityCounts } from "../src/games/community-counts";
import { readCommunityRanks, refreshCommunityRanks } from "../src/games/community-ranks";
import { handleGameStatsScheduled, refreshGameStats } from "../src/games/game-stats-job";
import { readGlobalRanks, refreshGlobalRanks } from "../src/games/global-ranks";
import type { JobsEnv } from "../src/env";
import { handleIgdbScheduled } from "../src/games/igdb-job";
import { drainIgdbQueue, enqueueMissingGameDetails } from "../src/games/igdb-queue";
import { type AffiliateConfig, affiliateProductUrl } from "../src/games/affiliate";
import { recordStorePrices } from "../src/games/deal-prices";
import { readDealsHub } from "../src/games/deals-hub";
import { discoveryDealCards } from "../src/games/gda-read";
import { sampleSteamPopularity } from "../src/games/steam-popularity-job";
import { type SteamPopularity, steamPopularity } from "../src/games/worldwide-popularity";
import app from "./helpers/site-app";
import { createMemorySessionStore } from "../src/sessions";
import { steamStore } from "../src/steam/store";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { pgReconciliationReads } from "../src/admin/reconciliation-reads";
import {
  reconciliationService,
  reconciliationServiceFor,
} from "../src/admin/reconciliation-service";
import { CALL_INTERNAL_ACTION, RECONCILE_CRON } from "../src/jobs/constants";
import { consume } from "../src/jobs/consumer";
import { pgPruneStores, pgQueueLedger, pgSingleFlight, pgUniqueLock } from "../src/jobs/postgres";
import { pgReconciliationStore } from "../src/jobs/reconciliation";
import type { BotClient, BotFailure, EventStore } from "../src/jobs/types";
import { cachedGame } from "./fixtures/igdb";
import { createJobsFixture, type JobsFixture } from "./helpers/jobs-db";
import { registerJobsServerTimeoutsAcceptance } from "./helpers/jobs-server-timeouts-acceptance";
import { testDatabaseUrl } from "./helpers/member-data-db";
import { cookieFor, env, MEMBER, MODERATOR } from "./helpers/member-data";
import { createMemberDataFixture } from "./helpers/member-data-db";

const HUMBLE_IMPACT = "https://humblebundleinc.sjv.io/c/4850778/2059850/25796";

type PlanNode = {
  "Relation Name"?: string;
  Alias?: string;
  "Actual Loops": number;
  "Shared Hit Blocks": number;
  "Shared Read Blocks": number;
  Plans?: PlanNode[];
};

function statsScanWork(plan: PlanNode, alias?: string): { scans: number; blocks: number } {
  if (plan["Relation Name"] === "game_member_stats" && (!alias || plan.Alias === alias)) {
    return {
      scans: plan["Actual Loops"],
      blocks: plan["Shared Hit Blocks"] + plan["Shared Read Blocks"],
    };
  }
  const work = { scans: 0, blocks: 0 };
  for (const child of plan.Plans ?? []) {
    const scan = statsScanWork(child, alias);
    work.scans += scan.scans;
    work.blocks += scan.blocks;
  }
  return work;
}

async function explainStatsRead(
  fixture: JobsFixture,
  statement: SQLWrapper | string,
  alias?: string,
) {
  if (typeof statement === "string") throw new Error("Expected a bound listing query");
  const [result] = await fixture.db.execute<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(
    query`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON, TIMING OFF) ${statement}`,
  );
  return statsScanWork(result!["QUERY PLAN"][0].Plan, alias);
}

type HubPlanNode = { "Node Type": string; "Actual Rows": number; Plans?: HubPlanNode[] };

function windowInputRows(plan: HubPlanNode): number | undefined {
  if (plan["Node Type"] === "WindowAgg") return plan.Plans?.[0]?.["Actual Rows"];
  return plan.Plans?.map(windowInputRows).find((rows) => rows !== undefined);
}

const unavailableChart = () => new Response(null, { status: 503 });
const steamChart = (ranks: { appid: number; rank: number }[]) =>
  Response.json({ response: { ranks } });

function holdChart(endpoint: string, fallback: typeof fetch = async () => unavailableChart()) {
  let start!: () => void;
  let reply!: (response: Response) => void;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const response = new Promise<Response>((resolve) => {
    reply = resolve;
  });
  const fetcher: typeof fetch = async (input, init) => {
    if (!String(input).includes(endpoint)) return fallback(input, init);
    start();
    return response;
  };
  return { started, reply, fetcher };
}

describe.skipIf(!process.env.DATABASE_URL)("postgres single-flight + unique lock", () => {
  let fixture: JobsFixture | undefined;
  let sql: postgres.Sql;
  const own = (prefix: string) => `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const unavailable = { kind: "unavailable" };
  const retry = { retryInSeconds: 120 };
  const advanceRetry = (key: string) => sql`update announcement_send_claims
    set claim_until = clock_timestamp() - interval '1 second' where idempotency_key = ${key}`;
  beforeAll(async () => {
    fixture = await createJobsFixture(process.env.DATABASE_URL!, { max: 4 });
    sql = fixture.client;
  });
  afterAll(async () => {
    await fixture?.dispose();
  });

  it("reserves Steam calls atomically, reschedules throttled apps and prunes old samples", async () => {
    const isolated = await createJobsFixture(process.env.DATABASE_URL!);
    const client = isolated.client;
    const fetcher = vi.fn<typeof fetch>();
    const hour = client`floor(extract(epoch from now()) / 3600)::int`;
    try {
      await client`insert into games (igdb_id, slug, allowlisted, steam_app_id) values
        (9000020, 'steam-poll-test', true, 9000020), (9000021, 'steam-poll-other', true, 9000021)`;
      await client`insert into game_steam_apps (app_id, next_reviews_at, review_total, review_positive, reviews_fetched_at)
        select app_id, now() + interval '1 hour', 15, 12, now() - interval '23 hours'
        from (values (9000020), (9000021)) as fixture(app_id)`;
      await client`insert into game_steam_player_samples values
        (9000020, now() - interval '32 days', 100), (9000020, now() - interval '25 hours', 0)`;
      await client`insert into steam_api_budget (hour, calls) values (${hour}, 3599)`;
      await sampleSteamPopularity(client, fetcher);
      expect(fetcher).not.toHaveBeenCalled();
      await client`update steam_api_budget set hour = ${hour} - 1, blocked_until = now() + interval '1 minute'`;
      await sampleSteamPopularity(client, fetcher);
      expect(fetcher).not.toHaveBeenCalled();
      await client`update steam_api_budget set blocked_until = null`;

      fetcher.mockResolvedValueOnce(
        new Response(null, { status: 429, headers: { "retry-after": "120" } }),
      );
      await sampleSteamPopularity(client, fetcher);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(
        await client`select calls, blocked_until > now() as blocked from steam_api_budget`,
      ).toEqual([{ calls: 2, blocked: true }]);
      expect(
        await client`select count(*)::int as total from game_steam_apps
        where next_players_at between now() + interval '9 minutes' and now() + interval '10 minutes'`,
      ).toEqual([{ total: 2 }]);
      expect(await client`select players from game_steam_player_samples`).toEqual([{ players: 0 }]);

      const [row] = await isolated.db.execute<{ popularity: SteamPopularity }>(query`
        select ${steamPopularity} as popularity from games game where igdb_id = 9000020`);
      expect(row?.popularity).toMatchObject({
        scope: "global",
        players: { latest: 0, peak24h: null, peak7d: 0, peak30d: 0 },
        reviews: { total: 15, positive: 12 },
      });
      expect(row?.popularity.players?.trend.filter((day) => day.peak !== null)).toMatchObject([
        { peak: 0 },
      ]);
      await client`update steam_api_budget set blocked_until = null`;
      await client`update game_steam_apps set next_players_at = now(), next_reviews_at = now()
        where app_id = 9000020`;
      fetcher.mockImplementation(async (url) =>
        String(url).includes("appreviews")
          ? Response.json({
              success: 1,
              query_summary: { total_reviews: 200, total_positive: 180 },
            })
          : Response.json({ response: { result: 1, player_count: 21 } }),
      );
      await sampleSteamPopularity(client, fetcher);
      expect(
        await client`select players from game_steam_player_samples order by observed_at`,
      ).toEqual([{ players: 0 }, { players: 21 }]);
      expect(
        await client`select review_total, review_positive from game_steam_apps where app_id = 9000020`,
      ).toEqual([{ review_total: 200, review_positive: 180 }]);
    } finally {
      await isolated.dispose();
    }
  });

  it("fills Steam trend gaps without mislabeling the oldest partial UTC day", async () => {
    await fixture!.db.transaction(async (tx) => {
      await tx.execute(query`set local time zone 'UTC'`);
      await tx.execute(query`insert into games (igdb_id, slug, allowlisted, steam_app_id)
        values (9000022, 'steam-trend-gaps', true, 9000022)`);
      await tx.execute(query`insert into game_steam_apps (app_id) values (9000022)`);
      // Build the samples in the read so the seven-day boundary is exact to the microsecond.
      const readTrend = (insideByMicros: number) =>
        tx.execute<{
          popularity: SteamPopularity;
          today: string;
          zero_day: string;
          inside_cutoff_day: string;
        }>(query`
        with game_steam_player_samples(app_id, observed_at, players) as (values
          (9000022, statement_timestamp() - interval '7 days' + ${insideByMicros} * interval '1 microsecond', 100),
          (9000022, statement_timestamp() - interval '25 hours', 0)
        )
        select ${steamPopularity} as popularity,
          statement_timestamp()::date::text as today,
          (statement_timestamp() - interval '25 hours')::date::text as zero_day,
          (statement_timestamp() - interval '7 days' + interval '1 microsecond')::date::text as inside_cutoff_day
        from games game where igdb_id = 9000022`);
      const [row] = await readTrend(0);
      if (!row) throw new Error("Steam popularity fixture missing");
      const trend = Array.from({ length: 7 }, (_, index) => {
        const day = new Date(row.today);
        day.setUTCDate(day.getUTCDate() - 6 + index);
        const date = day.toISOString().slice(0, 10);
        return { date, peak: date === row.zero_day ? 0 : null };
      });
      expect(row.popularity.players).toMatchObject({ peak7d: 0, peak30d: 100, trend });

      const [inside] = await readTrend(1);
      expect(inside?.popularity.players).toMatchObject({ peak7d: 100, peak30d: 100 });
      expect(inside?.popularity.players?.trend[0]).toEqual({
        date: inside!.inside_cutoff_day,
        peak: 100,
      });

      await tx.execute(query`delete from games where igdb_id = 9000022`);
      await tx.execute(query`delete from game_steam_apps where app_id = 9000022`);
    });
  });

  async function openGamePage() {
    const isolated = await createJobsFixture(process.env.DATABASE_URL!);
    onTestFinished(() => isolated.dispose());
    const { default: postgres } = await import("postgres");
    const statements: string[] = [];
    const client = installPerRequestStatementBound(
      postgres(testDatabaseUrl(process.env.DATABASE_URL!).href, {
        ...databaseOptions,
        connection: { search_path: isolated.schemaName },
        debug: (_connection, text) => statements.push(text.trim().split(/\s/, 1)[0]!.toLowerCase()),
      }),
      { groupReads: true },
    );
    onTestFinished(() => client.end({ timeout: 1 }));
    await isolated.client`insert into games
      (igdb_id, slug, allowlisted, name, steam_app_id, fetched_at, stale_at, details)
      values (9000023, 'one-transaction', true, 'One Transaction', 9000023, now(),
        now() + interval '1 day', '{}')`;
    await isolated.client`insert into game_steam_apps (app_id) values (9000023)`;
    await isolated.client`insert into game_steam_player_samples values (9000023, now(), 12)`;
    const db = drizzle(client, { schema }) as unknown as JobsFixture["db"];
    return { writer: isolated.client, db, statements };
  }

  it("reads a game and its upcoming events in one transaction", async () => {
    const { db, statements } = await openGamePage();
    const [upcoming, game] = await Promise.all([
      listGameUpcoming(db, "one-transaction"),
      loadCatalogGame(db, "one-transaction", vi.fn(), { includeOffers: true }),
    ]);
    expect(upcoming).toEqual([]);
    expect(game).toMatchObject({
      name: "One Transaction",
      steamPopularity: { players: { latest: 12 } },
    });
    expect(statements).toEqual(["begin", "set", "select", "select", "commit"]);
  });

  it.each(["refresh", "expiry"])(
    "uses catalog time after a price %s during the events read",
    async (change) => {
      const { writer, db } = await openGamePage();
      await writer`insert into game_deals
        (igdb_id, store_key, offer_key, currency, price_minor, product_url, observed_at, valid_until)
        values (9000023, 'steam', '9000023', 'USD', 1499, 'https://store.steampowered.com/app/9000023',
          now(), now() + interval '1 hour')`;

      const background: Promise<unknown>[] = [];
      const { pending } = await writer.begin(async (tx) => {
        await tx`lock table events in access exclusive mode`;
        const pending = Promise.all([
          listGameUpcoming(db, "one-transaction"),
          loadCatalogGame(db, "one-transaction", (job) => background.push(job), {
            includeOffers: true,
            rankScope: "global",
          }),
        ]);
        // Commit between the two reads without relying on a sleep.
        const blocked = () =>
          tx`select 1 from pg_locks where relation = 'events'::regclass and not granted`;
        await expect.poll(blocked).toHaveLength(1);
        if (change === "refresh") {
          await tx`update game_deals set price_minor = 999, observed_at = statement_timestamp()
            where igdb_id = 9000023`;
          await tx`insert into game_steam_player_samples values (9000023, statement_timestamp(), 42)`;
        } else {
          await tx`update game_deals set valid_until = statement_timestamp() where igdb_id = 9000023`;
          await tx`update games set fetched_at = statement_timestamp() - interval '24 hours',
            stale_at = statement_timestamp() where igdb_id = 9000023`;
          await tx`update game_steam_apps set review_total = 101, review_positive = 95,
            reviews_fetched_at = statement_timestamp() - interval '24 hours' where app_id = 9000023`;
          await tx`insert into game_member_stats
            (igdb_id, scope, metric, value, source_app_id, observed_at, valid_until) values
            (9000023, 'community', 'owned', 15, 9000023, now(), statement_timestamp()),
            (9000023, 'global', 'rank_steam_most_played', 3, 9000023, now(), statement_timestamp())`;
        }
        return { pending };
      });
      const [, game] = await pending;
      await Promise.all(background);
      if (change === "refresh") {
        expect(game).toMatchObject({
          deals: [{ amount: 9.99 }],
          steamPopularity: { players: { latest: 42 } },
        });
      } else {
        expect.soft(game).toMatchObject({
          deals: [],
          steamPopularity: { reviews: null },
          community: null,
          ranks: { global: [] },
        });
        expect(await writer`select igdb_id from igdb_sync_queue where igdb_id = 9000023`).toEqual([
          { igdb_id: 9000023 },
        ]);
      }
    },
  );

  it("ranks the catalog from public sources and caches each chart for a day", async () => {
    const capsule = (path: string) => ({
      logo: `https://shared.steamstatic.com/${path}/c.jpg?t=1`,
    });
    const isolated = await createJobsFixture(process.env.DATABASE_URL!);
    const client = isolated.client;
    try {
      const popularity = (value: number) =>
        JSON.stringify({
          popularity: [
            { type: 2, value: 999, at: 1 },
            { type: 1, value, at: 1 },
          ],
        });
      await client`insert into games (igdb_id, slug, allowlisted, steam_app_id, details) values
      (9100001, 'rank-a', true, 9100001, ${popularity(50)}::text::jsonb),
      (9100002, 'rank-b', true, 9100002, ${popularity(80)}::text::jsonb),
      (9100003, 'rank-c', true, null, null),
      (9100004, 'rank-hidden', false, 9100004, ${popularity(900)}::text::jsonb)`;
      await client`insert into game_steam_apps (app_id) values (9100001), (9100002), (9100004)`;
      await client`insert into game_steam_player_samples values
      (9100001, now() - interval '1 hour', 500), (9100002, now() - interval '2 hours', 100),
      (9100002, now() - interval '30 hours', 9999), (9100004, now(), 1000000)`;
      let topSellersUp = false;
      const fetcher = vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        if (topSellersUp && url.includes("GetWeeklyTopSellers"))
          return Response.json({ response: { ranks: [{ rank: 1, appid: 9100001, item: {} }] } });
        if (url.includes("GetMostPlayedGames"))
          return Response.json({ response: { ranks: [{ rank: 3, appid: 9100002 }] } });
        if (url.includes("popularwishlist"))
          return Response.json({
            items: [
              capsule("steam/bundles/9100002"),
              capsule("steam/apps/9100001/hash"),
              capsule("steam/apps/9100001/again"),
            ],
          });
        return new Response("unavailable", { status: 503 });
      });

      await refreshGlobalRanks(client, fetcher);
      expect(fetcher).toHaveBeenCalledTimes(3);
      const ranks = async (id: number) =>
        (await readGlobalRanks(isolated.db, id)).map(({ key, rank }) => [key, rank]);
      expect(await ranks(9100001)).toEqual([
        ["rank_igdb_popularity", 2],
        ["rank_steam_most_wishlisted", 2],
        ["rank_steam_peak_players", 1],
      ]);
      expect(await ranks(9100002)).toEqual([
        ["rank_igdb_popularity", 1],
        ["rank_steam_most_played", 3],
        ["rank_steam_peak_players", 2],
      ]);
      expect(await ranks(9100003)).toEqual([]);
      expect(await ranks(9100004)).toEqual([]);
      const [igdb] = await readGlobalRanks(isolated.db, 9100002);
      expect(igdb).toMatchObject({
        label: "IGDB visit popularity, among our games",
        source: "IGDB",
      });

      const before = await client`select metric, observed_at from game_member_stats order by 1, 2`;
      fetcher.mockClear();
      await refreshGlobalRanks(client, fetcher);
      expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
        expect.stringContaining("GetWeeklyTopSellers"),
      ]);
      expect(await client`select metric, observed_at from game_member_stats order by 1, 2`).toEqual(
        before,
      );

      await client`update game_member_stats set observed_at = observed_at - interval '25 hours'
        where metric = 'rank_steam_most_wishlisted'`;
      topSellersUp = true;
      fetcher.mockClear();
      await refreshGlobalRanks(client, fetcher);
      expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
        expect.stringContaining("GetWeeklyTopSellers"),
        expect.stringMatching(/filter=popularwishlist.*&cc=US$/),
      ]);
      expect((await readGlobalRanks(isolated.db, 9100001))[1]).toMatchObject({
        key: "rank_steam_most_wishlisted",
        label: "Steam Most Wishlisted (US store)",
        rank: 2,
      });
      expect(await ranks(9100001)).toContainEqual(["rank_steam_top_sellers", 1]);

      await client`update games set fetched_at = now(), stale_at = now() + interval '24 hours',
        name = case igdb_id when 9100001 then 'Zeta' when 9100002 then 'Beta' else 'Alpha' end
        where igdb_id between 9100001 and 9100004`;
      const played = async () =>
        (
          await listGamesIndex(isolated.db, { sort: "most-played", page: 1, community: false })
        ).games.map(({ slug, rank }) => [slug, rank]);
      expect(await played()).toEqual([
        ["rank-a", "Global #1"],
        ["rank-b", "Global #2"],
        ["rank-c", null],
      ]);
      const sellers = async () =>
        (
          await listGamesIndex(isolated.db, { sort: "top-sellers", page: 1, community: false })
        ).games.map(({ slug, rank }) => [slug, rank]);
      expect(await sellers()).toEqual([
        ["rank-a", "Global #1"],
        ["rank-c", null],
        ["rank-b", null],
      ]);
      await client`update game_member_stats set valid_until = now() - interval '1 second'
        where igdb_id = 9100001 and metric = 'rank_steam_peak_players'`;
      expect(await played()).toEqual([
        ["rank-b", "Global #2"],
        ["rank-c", null],
        ["rank-a", null],
      ]);

      await client`update games set steam_app_id = null where igdb_id = 9100002`;
      expect(await ranks(9100002)).toEqual([["rank_igdb_popularity", 1]]);
      expect((await played()).map(([, rank]) => rank)).toEqual([null, null, null]);

      await client`update games set steam_app_id = 9100005 where igdb_id = 9100001`;
      expect((await sellers()).map(([, rank]) => rank)).toEqual([null, null, null]);
      await client`update games set steam_app_id = 9100001 where igdb_id = 9100001`;
      expect((await sellers())[0]).toEqual(["rank-a", "Global #1"]);
      await client`update game_member_stats set valid_until = now() - interval '1 second'
        where igdb_id = 9100001 and metric = 'rank_steam_top_sellers'`;
      expect((await sellers()).map(([, rank]) => rank)).toEqual([null, null, null]);
    } finally {
      await isolated.dispose();
    }
  });

  it("commits catalog ranks during Steam waits and fences overlapping chart snapshots", async () => {
    const isolated = await createJobsFixture(process.env.DATABASE_URL!, { max: 2 });
    const client = isolated.client;
    const chart = (oldAppRank: number, newAppRank: number) =>
      steamChart([
        { appid: 9100011, rank: oldAppRank },
        { appid: 9100012, rank: newAppRank },
      ]);
    const olderChart = holdChart("GetMostPlayedGames");
    const newerChart = holdChart("GetMostPlayedGames");
    const requestTimeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation(() => new AbortController().signal);
    let older: Promise<void> | undefined;
    let newer: Promise<void> | undefined;
    try {
      await client`insert into games (igdb_id, slug, allowlisted, steam_app_id, details) values
        (9100010, 'rank-refresh-catalog', true, 9100010, '{"popularity":[{"type":1,"value":42}]}'),
        (9100011, 'rank-refresh-remapped', true, 9100011, null)`;
      await client`insert into game_steam_apps (app_id) values (9100010)`;
      await client`insert into game_steam_player_samples values (9100010, now(), 42)`;
      await client`insert into game_member_stats
        (igdb_id, scope, metric, value, source_app_id, observed_at, valid_until)
        values (9100010, 'global', 'rank_steam_top_sellers', 8, 9100010,
          now() - interval '25 hours', now() + interval '1 hour')`;
      const sales = () => client`select value::int, source_app_id::int, observed_at, valid_until
        from game_member_stats where metric = 'rank_steam_top_sellers'`;
      const lastSales = await sales();

      older = refreshGlobalRanks(client, olderChart.fetcher);
      await Promise.race([olderChart.started, older]);
      expect(
        (await readGlobalRanks(isolated.db, 9100010)).map(({ key, rank }) => [key, rank]),
      ).toEqual([
        ["rank_igdb_popularity", 1],
        ["rank_steam_peak_players", 1],
        ["rank_steam_top_sellers", 8],
      ]);

      newer = refreshGlobalRanks(client, newerChart.fetcher);
      await Promise.race([newerChart.started, newer]);
      await client`update games set steam_app_id = 9100012 where igdb_id = 9100011`;
      newerChart.reply(chart(2, 4));
      await newer;
      const mostPlayed =
        () => client`select value::int, source_app_id::int, observed_at, valid_until,
        valid_until = observed_at + interval '26 hours' as full_window
        from game_member_stats where igdb_id = 9100011 and metric = 'rank_steam_most_played'`;
      const newest = await mostPlayed();
      expect(newest).toEqual([
        {
          value: 4,
          source_app_id: 9100012,
          observed_at: expect.any(Date),
          valid_until: expect.any(Date),
          full_window: true,
        },
      ]);
      expect(await readGlobalRanks(isolated.db, 9100011)).toEqual([
        expect.objectContaining({ key: "rank_steam_most_played", rank: 4, source: "Steam Charts" }),
      ]);

      await client`insert into games (igdb_id, slug, allowlisted, steam_app_id)
        values (9100013, 'rank-refresh-added', true, 9100011)`;
      olderChart.reply(chart(1, 3));
      await older;
      expect(await mostPlayed()).toEqual(newest);
      expect(await client`select metric from game_member_stats where igdb_id = 9100013`).toEqual(
        [],
      );
      expect(await sales()).toEqual(lastSales);
    } finally {
      olderChart.reply(unavailableChart());
      newerChart.reply(unavailableChart());
      await Promise.allSettled([older, newer]);
      requestTimeout.mockRestore();
      await isolated.dispose();
    }
  });

  it("rejects an older chart after a newer success with no eligible Steam apps", async () => {
    const isolated = await createJobsFixture(process.env.DATABASE_URL!);
    const client = isolated.client;
    const olderChart = holdChart("GetMostPlayedGames");
    const newerChart = holdChart("GetMostPlayedGames");
    const requestTimeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation(() => new AbortController().signal);
    let older: Promise<void> | undefined;
    let newer: Promise<void> | undefined;
    const chart = (rank: number) => steamChart([{ appid: 9100020, rank }]);
    const mostPlayed = () => client`select value::int from game_member_stats
      where metric = 'rank_steam_most_played'`;
    try {
      await client`insert into games (igdb_id, slug, allowlisted, steam_app_id)
        values (9100020, 'rank-refresh-disabled', true, 9100020)`;
      older = refreshGlobalRanks(client, olderChart.fetcher);
      await Promise.race([olderChart.started, older]);
      newer = refreshGlobalRanks(client, newerChart.fetcher);
      await Promise.race([newerChart.started, newer]);

      await client`update games set allowlisted = false where igdb_id = 9100020`;
      newerChart.reply(chart(4));
      await newer;
      expect(await mostPlayed()).toEqual([]);

      await client`update games set allowlisted = true where igdb_id = 9100020`;
      olderChart.reply(chart(8));
      await older;
      expect(await mostPlayed()).toEqual([]);

      await refreshGlobalRanks(client, async (input) =>
        String(input).includes("GetMostPlayedGames") ? chart(2) : unavailableChart(),
      );
      expect(await mostPlayed()).toEqual([{ value: 2 }]);
    } finally {
      olderChart.reply(unavailableChart());
      newerChart.reply(unavailableChart());
      await Promise.allSettled([older, newer]);
      requestTimeout.mockRestore();
      await isolated.dispose();
    }
  });

  it("orders overlapping snapshots by each Steam chart request", async () => {
    const isolated = await createJobsFixture(process.env.DATABASE_URL!);
    const client = isolated.client;
    const chart = (rank: number) => steamChart([{ appid: 9100030, rank }]);
    const firstRun = holdChart("GetMostPlayedGames", async (input) =>
      String(input).includes("GetWeeklyTopSellers") ? chart(4) : unavailableChart(),
    );
    const secondRun = holdChart("GetWeeklyTopSellers");
    const requestTimeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation(() => new AbortController().signal);
    let first: Promise<void> | undefined;
    let second: Promise<void> | undefined;
    const sales = () => client`select value::int from game_member_stats
      where metric = 'rank_steam_top_sellers'`;
    try {
      await client`insert into games (igdb_id, slug, allowlisted, steam_app_id)
        values (9100030, 'rank-refresh-chart-order', true, 9100030)`;
      first = refreshGlobalRanks(client, firstRun.fetcher);
      await Promise.race([firstRun.started, first]);
      second = refreshGlobalRanks(client, secondRun.fetcher);
      await Promise.race([secondRun.started, second]);

      firstRun.reply(unavailableChart());
      await first;
      expect(await sales()).toEqual([{ value: 4 }]);

      secondRun.reply(chart(8));
      await second;
      expect(await sales()).toEqual([{ value: 4 }]);
    } finally {
      firstRun.reply(unavailableChart());
      secondRun.reply(unavailableChart());
      await Promise.allSettled([first, second]);
      requestTimeout.mockRestore();
      await isolated.dispose();
    }
  });

  it("ranks Community games by rounded counts at the publication floor", async () => {
    const isolated = await createJobsFixture(process.env.DATABASE_URL!);
    const client = isolated.client;
    const member = "community-rank-";
    try {
      await client`insert into games (igdb_id, slug, allowlisted, steam_app_id) values
        (9200001, 'crank-a', true, 9200001), (9200002, 'crank-b', true, 9200002),
        (9200003, 'crank-c', true, null), (9200004, 'crank-hidden', false, 9200004),
        (9200005, 'crank-d', true, 9200005), (9200006, 'crank-e', true, 9200006)`;
      await client`insert into users (id, username, member)
        select ${member} || n, 'Synthetic Member', true from generate_series(1, 30) as n`;
      await client`insert into member_steam_links (member_id, steam_id64, sync_opt_in, profile_public, last_synced_at)
        select ${member} || n, (76561198000002000 + n)::text, true, n <> 29,
          case when n = 30 then now() - interval '3 days'
            when n = 1 then now() - interval '47 hours' else now() end
        from generate_series(1, 30) as n`;
      await client`insert into member_steam_games (member_id, app_id, playtime_minutes, last_played_at)
        select ${member} || n, app, 60, case
          when app = 9200001 and n between 2 and 13 then now() - interval '1 day'
          when app = 9200002 then now() - interval '2 days'
          when app = 9200001 then now() - interval '20 days' end
        from generate_series(1, 30) as n, (values (9200001), (9200002), (9200004)) apps(app)
        where app <> 9200002 or n <= 9 or n >= 28`;
      await client`insert into member_steam_games (member_id, app_id, playtime_minutes)
        select ${member} || n, app, 60 from generate_series(1, 14) as n,
          (values (9200005), (9200006)) apps(app) where app = 9200006 or n <= 12`;
      await client`insert into member_game_lists (member_id, igdb_id, list, added_at)
        select ${member} || n, game, 'wishlist', case when game = 9200003 and n <= 11
          then now() - interval '1 day' else now() - interval '30 days' end
        from generate_series(1, 30) as n, (values (9200001), (9200003), (9200004)) games(game)
        where (game = 9200001 and (n <= 9 or n = 28)) or (game <> 9200001 and n <= 20)`;
      await steamStore(isolated.db).setCommunitySnapshotsOptOut(`${member}28`, true);
      await client`insert into users (id, username, member) values (${`${member}x`}, 'No Steam', true)`;
      await steamStore(isolated.db).setCommunitySnapshotsOptOut(`${member}x`, true);
      expect(await steamStore(isolated.db).communitySnapshotsOptOut(`${member}x`)).toBe(true);
      expect(await steamStore(isolated.db).communitySnapshotsOptOut(`${member}1`)).toBe(false);

      await refreshCommunityRanks(client);
      const ranks = async (game: number) =>
        (await readCommunityRanks(isolated.db, game)).map(({ key, rank }) => [key, rank]);
      expect(await ranks(9200001)).toEqual([
        ["rank_community_owned", 1],
        ["rank_community_played_week", 1],
      ]);
      expect(await ranks(9200002)).toEqual([]);
      expect(await ranks(9200005)).toEqual([["rank_community_owned", 2]]);
      expect(await ranks(9200006)).toEqual([["rank_community_owned", 2]]);
      expect(await ranks(9200003)).toEqual([
        ["rank_community_most_wanted", 1],
        ["rank_community_trending", 1],
      ]);
      expect(await ranks(9200004)).toEqual([]);
      expect(
        await client`select metric, valid_until < now() + interval '90 minutes' as early
          from game_member_stats where igdb_id = 9200001 and value is not null order by metric`,
      ).toEqual([
        { metric: "rank_community_owned", early: true },
        { metric: "rank_community_played_week", early: false },
      ]);
      await client`update games set name = 'Rank C', fetched_at = now(),
        stale_at = now() + interval '24 hours' where igdb_id = 9200003`;
      const dated = () => client`select added_at from member_game_lists
        where member_id = ${`${member}15`} and igdb_id = 9200003`;
      const [saved] = await dated();
      expect(await accountGameLists(isolated.db).set(`${member}15`, 9200003, "wishlist")).toBe(
        true,
      );
      expect(await dated()).toEqual([saved]);
      expect((await readCommunityRanks(isolated.db, 9200003))[0]).toMatchObject({
        label: "Most wanted",
        source: "Together We Own wishlists",
      });
      const wanted = async (community: boolean) =>
        (await listGamesIndex(isolated.db, { sort: "most-wanted", page: 1, community })).games.map(
          ({ slug, rank }) => [slug, rank],
        );
      expect(await wanted(true)).toEqual([["crank-c", "Community Top 100"]]);
      expect(await wanted(false)).toEqual([["crank-c", null]]);
      await client`update games set name = 'Rank A', fetched_at = now(),
        stale_at = now() + interval '24 hours' where igdb_id = 9200001`;
      await client`insert into game_member_stats (igdb_id, scope, metric, value, observed_at, valid_until)
        values (9200001, 'community', 'rank_community_most_wanted', 2, now(), now() + interval '1 hour')
        on conflict (igdb_id, scope, metric) do update set value = excluded.value`;
      expect(await wanted(true)).toEqual([
        ["crank-a", "Community Top 100"],
        ["crank-c", "Community Top 100"],
      ]);

      const before =
        await client`select metric, igdb_id, observed_at from game_member_stats order by 1, 2`;
      await client`delete from member_game_lists`;
      await refreshCommunityRanks(client);
      expect(
        await client`select metric, igdb_id, observed_at from game_member_stats order by 1, 2`,
      ).toEqual(before);

      await client`update game_member_stats set observed_at = observed_at - interval '2 hours'`;
      await refreshCommunityRanks(client);
      expect(await ranks(9200003)).toEqual([]);
    } finally {
      await isolated.dispose();
    }
  });

  it("reads sparse Games index ranks in fewer blocks with identical pages", async () => {
    const isolated = await createJobsFixture(process.env.DATABASE_URL!);
    const client = isolated.client;
    const igdbIdOffset = 9_300_000;
    try {
      await client`insert into games
        (igdb_id, slug, name, steam_app_id, allowlisted, fetched_at, stale_at, genres)
        select ${igdbIdOffset} + n, 'sparse-' || lpad(n::text, 4, '0'),
          case when n < 2400 then 'Game ' || lpad((case when n = 2396 then 2395 else n end)::text, 4, '0') end,
          case when n <> 2396 then n end, n <> 2399,
          case when n < 2400 then now() end, case when n < 2400 then now() + interval '24 hours' end,
          case when n between 2395 and 2396 then array['Indie'] else array['RPG'] end
        from generate_series(1, 2400) as n`;
      await client`insert into game_member_stats
        (igdb_id, scope, metric, value, source_app_id, observed_at, valid_until)
        select game.igdb_id, chart.scope, chart.metric,
          case
            when chart.metric = 'rank_steam_peak_players' and n >= 2370
              then case when n = 2395 then 5 else 2401 - n end
            when chart.metric = 'rank_community_most_wanted' and n >= 2370
              then case n
                when 2370 then 1001 when 2371 then 250 when 2372 then 251 when 2373 then 501
                when 2395 then 80 else 2401 - n end
            when chart.metric = 'owned' and n % 40 = 0 then 20
            when chart.metric = 'rank_igdb_popularity' and n % 5 = 0 then n
          end,
          case when n = 2397 then 9999999
            when chart.metric <> 'rank_community_most_wanted' then game.steam_app_id end,
          now(), case when n = 2398 then now() - interval '1 minute' else now() + interval '1 hour' end
        from generate_series(1, 2400) as n
        join games game on game.igdb_id = ${igdbIdOffset} + n
        cross join (values
          ('global'::game_stat_scope, 'rank_steam_peak_players'),
          ('global', 'rank_igdb_popularity'), ('global', 'rank_steam_most_played'),
          ('global', 'rank_steam_top_sellers'), ('global', 'rank_steam_most_wishlisted'),
          ('community', 'rank_community_most_wanted'), ('community', 'rank_community_trending'),
          ('community', 'rank_community_owned'), ('community', 'rank_community_played_week'),
          ('community', 'owned'), ('community', 'played_this_month')
        ) as chart(scope, metric)
        where n <> 2374`;
      await client`analyze games`;
      await client`analyze game_member_stats`;

      const read = vi.spyOn(isolated.db, "execute");
      for (const sort of ["most-played", "most-wanted"] as const) {
        const { scope, metric } = GAMES_RANK_SORTS[sort];
        const communityRank = scope === "community";
        const oldRank = communityRank
          ? query`case when min(stat.value) <= 100 then 100 when min(stat.value) <= 250 then 250
              when min(stat.value) <= 500 then 500 when min(stat.value) <= 1000 then 1000 end`
          : query`min(stat.value)`;

        for (const page of [1, 2, 70, 100, 101]) {
          const actual = await listGamesIndex(isolated.db, { sort, page, community: true });
          const [statement] = read.mock.lastCall!;
          const baseline = query`
            select game.slug, game.name, game.cover_url, game.genres, game.platforms,
              to_char(game.release_date, 'YYYY-MM-DD') as release_date,
              ${communityCounts} as community, ranked.rank::text as rank
            from games game, lateral (
              select ${oldRank} as rank from game_member_stats stat
              where stat.igdb_id = game.igdb_id and stat.scope = ${scope} and stat.metric = ${metric}
                and stat.valid_until > now()
                and (stat.source_app_id is null or stat.source_app_id = game.steam_app_id)
            ) ranked
            where game.allowlisted and game.fetched_at is not null
            order by ranked.rank asc nulls last, game.name, game.slug
            limit ${GAMES_INDEX_PAGE_SIZE + 1} offset ${(page - 1) * GAMES_INDEX_PAGE_SIZE}`;
          const before = await isolated.db.execute<{
            slug: string;
            rank: string | null;
            community: CommunityCounts | null;
          }>(baseline);
          expect(
            actual.games.map(({ slug, rank, community: counts }) => [slug, rank, counts]),
          ).toEqual(
            before
              .slice(0, GAMES_INDEX_PAGE_SIZE)
              .map((row) => [
                row.slug,
                row.rank === null
                  ? null
                  : `${communityRank ? "Community Top " : "Global #"}${row.rank}`,
                row.community,
              ]),
          );
          expect(actual.hasNext).toBe(page < 100);
          expect(actual.games).toHaveLength(page < 100 ? 24 : page === 100 ? 22 : 0);

          if (page === 100) {
            expect(actual.games.slice(-2).map(({ slug, rank }) => [slug, rank])).toEqual([
              ["sparse-2397", null],
              ["sparse-2398", null],
            ]);
          }
          if (page === 1 || page === 70) {
            const previous = await explainStatsRead(isolated, baseline, "stat");
            const current = await explainStatsRead(isolated, statement, "stat");
            console.info(`${sort} page ${page} rank reads`, { previous, current });
            expect(current.scans).toBeGreaterThan(0);
            expect(current.scans).toBeLessThan(previous.scans);
            expect(current.blocks).toBeGreaterThan(0);
            expect(current.blocks).toBeLessThan(previous.blocks);
          }
        }

        const filtered = await listGamesIndex(isolated.db, {
          sort,
          page: 1,
          community: true,
          filters: { genre: ["Indie"] },
        });
        const tie = communityRank ? "Community Top 100" : "Global #5";
        expect(filtered.games.map(({ slug, rank }) => [slug, rank])).toEqual([
          ["sparse-2395", tie],
          ["sparse-2396", tie],
        ]);
        expect(filtered.hasNext).toBe(false);
      }

      const offOrigin = await listGamesIndex(isolated.db, {
        sort: "most-wanted",
        page: 1,
        community: false,
      });
      expect(offOrigin.games[0]).toMatchObject({
        slug: "sparse-0001",
        rank: null,
        community: null,
      });
      const [statement] = read.mock.lastCall!;
      expect(await explainStatsRead(isolated, statement)).toEqual({ scans: 0, blocks: 0 });
    } finally {
      await isolated.dispose();
    }
  });

  it("seeds merchant settings and stores independent historical lows", async () => {
    const stores = await sql`select store_key, network, enabled, affiliate_tag, link_method,
      param_name, link_template, product_hosts from store_affiliate_configs order by store_key`;
    const keys = (network: string) =>
      stores.filter((store) => store.network === network).map(({ store_key }) => store_key);
    expect(stores.map(({ store_key }) => store_key)).toEqual(
      `2game battlenet ea epic eshop fanatical gamersgate gmg gog guildwars2 humble-bundle
        indiegala psn steam ubisoft voidu xbox`.split(/\s+/),
    );
    expect([keys("cj"), keys("impact")]).toEqual([
      ["fanatical", "gamersgate", "gog", "guildwars2", "voidu"],
      ["eshop", "gmg", "ubisoft"],
    ]);
    expect(stores.filter(({ enabled }) => enabled).map(({ store_key }) => store_key)).toEqual([
      "humble-bundle",
      "steam",
    ]);
    expect(
      stores.every(({ affiliate_tag, product_hosts }) => !affiliate_tag && product_hosts.length),
    ).toBe(true);
    expect(stores.find(({ store_key }) => store_key === "humble-bundle")).toMatchObject({
      link_method: "network_template",
      link_template: `${HUMBLE_IMPACT}?u={url_encoded}`,
      product_hosts: ["humblebundle.com", "www.humblebundle.com"],
    });
    await expect(
      sql`update store_affiliate_configs set link_method = 'param' where store_key = 'gog'`,
    ).rejects.toThrow(/store_affiliate_configs_link_valid/);
    await sql`insert into games (igdb_id, slug, allowlisted, name, fetched_at, stale_at)
      values (9000004, 'catalog-deal', true, 'Catalog Deal', now(), now() + interval '24 hours')`;
    const [deal] = await sql<{ id: string }[]>`insert into game_deals
      (igdb_id, store_key, offer_key, currency, price_minor, product_url, observed_at, valid_until)
      values (9000004, 'humble-bundle', 'catalog-deal', 'USD', 1999,
        'https://www.humblebundle.com/store/catalog-deal', now(), now() + interval '1 hour')
      returning id`;
    await sql`insert into game_price_history (deal_id, observed_at, price_minor)
      values (${deal!.id}, now() - interval '1 day', 999), (${deal!.id}, now(), 1999)`;
    expect(
      await sql`select min(price_minor) as low from game_price_history
      where deal_id = ${deal!.id}`,
    ).toEqual([{ low: 999 }]);
    await sql`with steam_game as (
      insert into games (igdb_id, slug, allowlisted, name, fetched_at, stale_at)
      values (9000009, 'earlier-steam', true, 'A Steam Game', now(), now() + interval '24 hours') returning igdb_id
    ) insert into game_deals
      (igdb_id, store_key, offer_key, currency, price_minor, product_url,
        observed_at, valid_until, is_discounted)
      select igdb_id, 'steam', 'sitemap-fixture-' || n, 'USD', 1999,
        'https://store.steampowered.com/app/1', now(), now() + interval '1 hour', true
      from steam_game cross join generate_series(1, 101) as offers(n)`;
    expect(await loadCatalogDeals(fixture!.db, "catalog-deal")).toEqual([
      expect.objectContaining({
        href: `${HUMBLE_IMPACT}?u=${encodeURIComponent("https://www.humblebundle.com/store/catalog-deal")}`,
        sponsored: true,
      }),
    ]);
    await sql`update store_affiliate_configs set link_method = 'param' where store_key = 'humble-bundle'`;
    expect(await loadCatalogDeals(fixture!.db, "catalog-deal")).toEqual([]);
    await sql`update store_affiliate_configs set affiliate_tag = 'fixture' where store_key = 'humble-bundle'`;
    await sql`update game_deals set is_discounted = true where id = ${deal!.id}`;
    const hubOffers = await loadCatalogDeals(fixture!.db);
    const game = await loadCatalogGame(fixture!.db, "catalog-deal", vi.fn(), {
      includeOffers: true,
    });
    expect(game?.deals).toEqual(await loadCatalogDeals(fixture!.db, "catalog-deal"));
    expect(hubOffers).toHaveLength(100);
    expect(hubOffers).toContainEqual(
      expect.objectContaining({
        href: "https://www.humblebundle.com/store/catalog-deal?partner=fixture",
        price: "USD\u00a019.99",
        sponsored: true,
      }),
    );
    expect(hubOffers).toContainEqual(
      expect.objectContaining({ href: "https://store.steampowered.com/app/1", sponsored: false }),
    );
    const humbleOffers = await loadCatalogDeals(fixture!.db, undefined, "humble");
    expect(humbleOffers).toEqual([
      expect.objectContaining({ slug: "catalog-deal", sponsored: true }),
    ]);
    const steamOffers = await loadCatalogDeals(fixture!.db, undefined, "steam");
    expect(steamOffers).toHaveLength(100);
    expect(steamOffers.every((offer) => offer.store === "Steam")).toBe(true);
    expect(await loadCatalogStoreDeals(fixture!.db)).toEqual([
      { store: "humble", deals: humbleOffers },
      { store: "steam", deals: steamOffers },
    ]);

    await sql`update store_affiliate_configs set enabled = false where store_key = 'humble-bundle'`;
    try {
      expect(await loadCatalogStoreDeals(fixture!.db)).toEqual([
        { store: "humble", deals: [] },
        { store: "steam", deals: steamOffers },
      ]);
    } finally {
      await sql`update store_affiliate_configs set enabled = true where store_key = 'humble-bundle'`;
    }

    // The later Steam game fits the budget but cannot reach the unfiltered cap.
    await sql`insert into games (igdb_id, slug, allowlisted, name, fetched_at, stale_at)
      values (9000090, 'later-budget-game', true, 'Z Budget Game', now(), now() + interval '1 day')`;
    try {
      await sql`insert into game_deals
        (igdb_id, store_key, offer_key, currency, price_minor, product_url, observed_at, valid_until, is_discounted)
        values
        (9000090, 'steam', 'budget-boundary', 'USD', 29, 'https://store.steampowered.com/app/2', now(), now() + interval '1 hour', true),
        (9000090, 'steam', 'budget-above', 'USD', 30, 'https://store.steampowered.com/app/3', now(), now() + interval '1 hour', true),
        (9000090, 'steam', 'budget-regular', 'USD', 20, 'https://store.steampowered.com/app/4', now(), now() + interval '1 hour', false),
        (9000090, 'steam', 'budget-foreign-paid', 'JPY', 1, 'https://store.steampowered.com/app/5', now(), now() + interval '1 hour', true),
        (9000090, 'steam', 'budget-foreign-free', 'EUR', 0, 'https://store.steampowered.com/app/6', now(), now() + interval '1 hour', false),
        (9000090, 'steam', 'budget-free', 'USD', 0, 'https://store.steampowered.com/app/7', now(), now() + interval '1 hour', false),
        (9000090, 'steam', 'budget-expired', 'USD', 0, 'https://store.steampowered.com/app/8', now() - interval '2 hours', now() - interval '1 hour', false)`;
      const unfiltered = await loadCatalogDeals(fixture!.db);
      expect(unfiltered).toHaveLength(100);
      expect(unfiltered.some((offer) => offer.slug === "later-budget-game")).toBe(false);
      const filtered = await loadCatalogDeals(fixture!.db, undefined, undefined, false, 29);
      const free = { currency: "USD", amount: 0, href: "https://store.steampowered.com/app/7" };
      expect(filtered).toHaveLength(2);
      expect(filtered).toEqual(
        expect.arrayContaining([
          expect.objectContaining(free),
          expect.objectContaining({
            currency: "USD",
            amount: 0.29,
            href: "https://store.steampowered.com/app/2",
          }),
        ]),
      );
      expect(await loadCatalogDeals(fixture!.db, undefined, undefined, false, 0)).toEqual([
        expect.objectContaining(free),
      ]);
      expect(await loadCatalogDeals(fixture!.db, undefined, undefined, true, 29)).toEqual([
        expect.objectContaining(free),
      ]);
    } finally {
      await sql`delete from game_deals where igdb_id = 9000090`;
      await sql`delete from games where igdb_id = 9000090`;
    }

    await sql`update game_deals set is_discounted = false where igdb_id in (9000004, 9000009)`;
    expect(await loadCatalogDeals(fixture!.db)).toEqual([]);
    expect(await loadCatalogDeals(fixture!.db, "earlier-steam")).toHaveLength(100);
    expect(await loadCatalogStoreDeals(fixture!.db)).toEqual([
      { store: "humble", deals: [] },
      { store: "steam", deals: [] },
    ]);

    await sql`update store_affiliate_configs set affiliate_tag = null where store_key = 'humble-bundle'`;
    await sql`update game_deals set is_discounted = true,
      affiliate_url = 'https://humblebundle.sjv.io/c/10/20/30?prodsku=catalog-deal'
      where id = ${deal!.id}`;
    const [tracked] = await loadCatalogDeals(fixture!.db);
    expect(tracked?.sponsored).toBe(true);
    const link = new URL(tracked!.href);
    expect(link.origin).toBe("https://humblebundle.sjv.io");
    expect(link.searchParams.get("u")).toBe("https://www.humblebundle.com/store/catalog-deal");

    const indieGala = "https://www.indiegala.com/store/game/example-game/123";
    const [indie] = await sql<{ id: string }[]>`insert into game_deals
      (igdb_id, store_key, offer_key, currency, price_minor, product_url, observed_at, valid_until, is_discounted)
      values (9000004, 'indiegala', '123', 'USD', 999, ${indieGala}, now(), now() + interval '30 minutes', true)
      returning id`;
    expect(await loadSponsoredDeal(fixture!.db, indie!.id)).toBeNull();
    await sql`update store_affiliate_configs set enabled = true, link_method = 'param',
      param_name = 'ref', affiliate_tag = 'fixture' where store_key = 'indiegala'`;
    expect(await loadCatalogDeals(fixture!.db)).toContainEqual(
      expect.objectContaining({ href: `${indieGala}?ref=fixture`, sponsored: true }),
    );
    expect(await loadSponsoredDeal(fixture!.db, indie!.id)).toEqual({
      href: `${indieGala}?ref=fixture`,
      slug: "catalog-deal",
      store: "indiegala",
    });
    await sql`update store_affiliate_configs set enabled = false where store_key = 'indiegala'`;
    expect(await loadSponsoredDeal(fixture!.db, indie!.id)).toBeNull();
  });

  it("filters verified zero-price offers before the hub and store limits", async () => {
    const isolated = await createJobsFixture(process.env.DATABASE_URL!);
    const db = isolated.db;
    const client = isolated.client;
    try {
      await client`insert into games (igdb_id, slug, name, allowlisted, fetched_at, stale_at) values
        (9000100, 'paid-fixture', 'A Paid Fixture', true, now(), now() + interval '1 day'),
        (9000101, 'free-fixture', 'Z Free Fixture', true, now(), now() + interval '1 day'),
        (9000102, 'revoked-fixture', 'Revoked Fixture', false, now(), now() + interval '1 day'),
        (9000103, 'unfetched-fixture', null, true, null, null)`;
      await client`insert into game_deals
        (igdb_id, store_key, offer_key, currency, price_minor, is_discounted, product_url, observed_at, valid_until)
        select 9000100, 'steam', n::text, 'USD', 999, true, 'https://store.steampowered.com/app/1',
          now(), now() + interval '30 minutes'
        from generate_series(101, 200) n`;
      await client`insert into game_deals
        (igdb_id, store_key, offer_key, currency, price_minor, product_url, observed_at, valid_until)
        select game, 'steam', sku, 'USD', 0, 'https://store.steampowered.com/app/' || sku,
          now() + observed * interval '1 minute', now() + expiry * interval '1 minute'
        from (values (9000101, '2', -5, 25), (9000101, '3', -30, -1), (9000101, '4', 1, 30),
                     (9000102, '5', -5, 25), (9000103, '6', -5, 25))
          as offers(game, sku, observed, expiry)`;

      for (const store of [undefined, "steam"] as const) {
        const all = await loadCatalogDeals(db, undefined, store);
        expect(all).toHaveLength(100);
        expect(all.every((deal) => deal.amount > 0)).toBe(true);
        expect(await loadCatalogDeals(db, undefined, store, true)).toEqual([
          expect.objectContaining({
            slug: "free-fixture",
            href: "https://store.steampowered.com/app/2",
            amount: 0,
          }),
        ]);
      }
      expect(await loadCatalogDeals(db, undefined, "humble", true)).toEqual([]);
      await client`update game_deals set price_minor = 499 where store_key = 'steam' and offer_key = '2'
        and igdb_id = 9000101`;
      expect(await loadCatalogDeals(db, undefined, "steam", true)).toEqual([]);
    } finally {
      await isolated.dispose();
    }
  });

  it("cuts Deals hub window input from 1007 to 107 rows with the same ordered top 100", async () => {
    const isolated = await createJobsFixture(process.env.DATABASE_URL!);
    const client = isolated.client;
    const gameIdBase = 9_300_000;
    try {
      await client`
        insert into games (igdb_id, slug, name, allowlisted, fetched_at, stale_at)
        select ${gameIdBase} + n, 'hub-rank-' || n,
          case when n <= 20 then 'Published ' || lpad(n::text, 2, '0')
            when n < 23 then 'A Early Game' end,
          n <> 22, case when n < 23 then now() end,
          case when n < 23 then now() + interval '24 hours' end
        from generate_series(1, 23) n`;
      await client`
        insert into game_deals (id, igdb_id, store_key, offer_key, currency,
          price_minor, product_url, observed_at, valid_until, is_discounted)
        select md5('steam-live-' || n)::uuid, ${gameIdBase} + 1 + (n - 1) % 20, 'steam', 'live-' || n, 'USD',
          1999, 'https://store.steampowered.com/app/1', now(), now() + interval '1 day', true
        from generate_series(1, 1000) n
        union all
        select md5('humble-live-' || n)::uuid, ${gameIdBase} + n, 'humble-bundle', 'live-' || n, 'USD',
          0, 'https://www.humblebundle.com/store/example-game', now(), now() + interval '1 day', false
        from generate_series(1, 7) n
        union all
        select md5('steam-expired-' || n)::uuid, ${gameIdBase + 21}::int, 'steam', 'expired-' || n, 'USD',
          1999, 'https://store.steampowered.com/app/1', now() - interval '1 day', now(), true
        from generate_series(1, 105) n`;
      await client`update store_affiliate_configs set enabled = true where store_key = 'gog'`;
      await client`
        insert into game_deals (igdb_id, store_key, offer_key, currency, price_minor, product_url,
          observed_at, valid_until, is_discounted)
        values
          (${gameIdBase + 21}, 'steam', 'future', 'USD', 1999, 'https://store.steampowered.com/app/1',
            now() + interval '1 hour', now() + interval '1 day', true),
          (${gameIdBase + 21}, 'steam', 'full-price', 'USD', 1999, 'https://store.steampowered.com/app/1',
            now(), now() + interval '1 day', false),
          (${gameIdBase + 22}, 'steam', 'unlisted', 'USD', 0, 'https://store.steampowered.com/app/1',
            now(), now() + interval '1 day', false),
          (${gameIdBase + 23}, 'steam', 'unfetched', 'USD', 0, 'https://store.steampowered.com/app/1',
            now(), now() + interval '1 day', false),
          (${gameIdBase + 21}, '2game', 'disabled', 'USD', 0, 'https://2game.com/example-game',
            now(), now() + interval '1 day', false),
          (${gameIdBase + 21}, 'gog', 'unsupported', 'USD', 0, 'https://www.gog.com/game/example_game',
            now(), now() + interval '1 day', false)`;
      await client`analyze game_deals`;
      await client`analyze games`;

      const original = query`
        SELECT d.id, d.observed_at, d.valid_until
        FROM game_deals d JOIN games g USING (igdb_id) JOIN store_affiliate_configs s USING (store_key)
        WHERE g.allowlisted AND g.fetched_at IS NOT NULL AND s.enabled
          AND (s.store_key, s.network) IN (('humble-bundle', 'humble'), ('steam', 'steam'), ('2game', '2game'))
          AND (s.store_key <> 'humble-bundle' OR d.affiliate_url IS NOT NULL OR s.affiliate_tag IS NOT NULL
            OR s.link_method = 'network_template')
          AND d.observed_at <= now() AND d.valid_until > now()
          AND (d.is_discounted OR d.price_minor = 0)
        ORDER BY row_number() OVER (PARTITION BY s.store_key ORDER BY g.name, d.id), s.store_key
        LIMIT 100`;
      const baseline = await isolated.db.execute<{
        id: string;
        observed_at: Date | string;
        valid_until: Date | string;
      }>(original);
      const execute = vi.spyOn(isolated.db, "execute");
      const deals = await loadCatalogDeals(isolated.db);
      const bounded = execute.mock.calls[0]?.[0];
      execute.mockRestore();
      if (!bounded || typeof bounded === "string") throw new Error("Missing Deals hub SQL");
      expect(deals).toHaveLength(100);
      expect(
        deals.map(({ id, observedAt, validUntil }) => ({ id, observedAt, validUntil })),
      ).toEqual(
        baseline.map(({ id, observed_at, valid_until }) => ({
          id,
          observedAt: new Date(observed_at).toISOString(),
          validUntil: new Date(valid_until).toISOString(),
        })),
      );
      expect(deals.filter((deal) => deal.sponsored)).toHaveLength(7);
      expect(deals.slice(0, 2)).toMatchObject([
        {
          href: `${HUMBLE_IMPACT}?u=${encodeURIComponent("https://www.humblebundle.com/store/example-game")}`,
          sponsored: true,
        },
        { href: "https://store.steampowered.com/app/1", sponsored: false },
      ]);

      const explain = async (statement: SQLWrapper) => {
        const [row] = await isolated.db.execute<{ "QUERY PLAN": [{ Plan: HubPlanNode }] }>(
          query`EXPLAIN (ANALYZE, FORMAT JSON, TIMING OFF) ${statement}`,
        );
        return windowInputRows(row!["QUERY PLAN"][0].Plan);
      };
      expect(await explain(original)).toBe(1007);
      expect(await explain(bounded)).toBe(107);

      await client`update game_deals set product_url = 'https://example.com/refused'
        where id = ${deals[0]!.id}`;
      expect((await loadCatalogDeals(isolated.db)).map(({ id }) => id)).toEqual(
        baseline.slice(1).map(({ id }) => id),
      );
    } finally {
      await isolated.dispose();
    }
  });

  it("filters Deals hub and merchant candidates before the offer limits", async () => {
    const isolated = await createJobsFixture(process.env.DATABASE_URL!);
    const { client } = isolated;
    try {
      await client`
        insert into games (igdb_id, slug, name, allowlisted, fetched_at, stale_at) values
          (9300100, 'filter-early', 'A Filter Fixture', true, now(), now() + interval '1 day'),
          (9300101, 'filter-late', 'Z Filter Fixture', true, now(), now() + interval '1 day')`;
      await client`
        insert into game_deals (id, igdb_id, store_key, offer_key, currency, price_minor, product_url,
          observed_at, valid_until, is_discounted, historical_low_cents, is_historical_low)
        select lpad(n::text, 32, '0')::uuid, 9300100, 'steam', n::text, 'USD', 1999,
          'https://store.steampowered.com/app/1', now(), now() + interval '1 hour', true, 999, false
        from generate_series(1, 1000) n
        union all
        select lpad(n::text, 32, '0')::uuid, 9300101, store, n::text, currency, price,
          case when store = 'steam' then 'https://store.steampowered.com/app/1'
            else 'https://www.humblebundle.com/store/example-game' end,
          now() + observed * interval '1 minute', now() + expiry * interval '1 minute',
          discounted, case when low then price else null end, low
        from (values
          (1001, 'steam', 'USD', 29, true, true, -1, 60),
          (1002, 'steam', 'USD', 30, true, true, -1, 60),
          (1003, 'steam', 'EUR',  0, false, true, -1, 60),
          (1004, 'steam', 'USD',  0, false, false, -1, 60),
          (1005, 'humble-bundle', 'USD', 0, false, true, -1, 60),
          (1006, 'humble-bundle', 'USD', 29, true, false, -1, 60),
          (1007, 'steam', 'USD',  0, false, true, -60, -1),
          (1008, 'steam', 'USD',  0, false, true, 1, 60),
          (1009, 'steam', 'USD', 29, false, true, -1, 60)
        ) as offers(n, store, currency, price, discounted, low, observed, expiry)`;
      await client`analyze game_deals`;
      await client`analyze games`;

      const logQuery = vi.fn<(statement: string, params: unknown[]) => void>();
      const db = drizzle(client, { schema: { ...schema, ...adminSchema }, logger: { logQuery } });
      const bindings = { ...env, ADMIN_DB: db, GDA_ENABLED: "false" };
      async function measure({
        store,
        free = false,
        low = false,
        max,
      }: {
        store?: DealStoreSlug;
        free?: boolean;
        low?: boolean;
        max?: number;
      } = {}) {
        logQuery.mockClear();
        const { deals } = await readDealsHub(
          bindings,
          { route: "/deals", requestId: undefined },
          store,
          undefined,
          free,
          low,
          max,
        );
        expect(logQuery).toHaveBeenCalledTimes(1);
        const [statement, params] = logQuery.mock.calls[0]!;
        const [row] = await client.unsafe<{ "QUERY PLAN": [{ Plan: HubPlanNode }] }[]>(
          `EXPLAIN (ANALYZE, FORMAT JSON, TIMING OFF) ${statement}`,
          params as postgres.ParameterOrJSON<never>[],
        );
        const plan = row!["QUERY PLAN"][0].Plan;
        return {
          ids: deals.map(({ id }) => Number(id.slice(-12))),
          rows: plan["Actual Rows"],
          windowRows: windowInputRows(plan),
        };
      }

      const firstIds = (count: number) => Array.from({ length: count }, (_, i) => i + 1);
      expect(await measure()).toEqual({
        ids: [1005, 1, 1006, ...firstIds(98).slice(1)],
        rows: 100,
        windowRows: 102,
      });
      expect(await measure({ store: "steam" })).toEqual({
        ids: firstIds(100),
        rows: 100,
        windowRows: undefined,
      });
      expect.soft(await measure({ low: true })).toEqual({
        ids: [1005, 1001, 1002, 1003],
        rows: 4,
        windowRows: 4,
      });
      expect.soft(await measure({ store: "steam", low: true })).toEqual({
        ids: [1001, 1002, 1003],
        rows: 3,
        windowRows: undefined,
      });
      expect(await measure({ free: true })).toEqual({
        ids: [1005, 1003, 1004],
        rows: 3,
        windowRows: 3,
      });
      expect(await measure({ store: "steam", free: true })).toEqual({
        ids: [1003, 1004],
        rows: 2,
        windowRows: undefined,
      });
      expect(await measure({ max: 29 })).toEqual({
        ids: [1005, 1001, 1006, 1004],
        rows: 4,
        windowRows: 4,
      });
      expect.soft(await measure({ low: true, max: 29 })).toEqual({
        ids: [1005, 1001],
        rows: 2,
        windowRows: 2,
      });
    } finally {
      await isolated.dispose();
    }
  });

  it.each([
    [undefined, false],
    ["steam", false],
    [undefined, true],
    ["steam", true],
  ] as const)(
    "refills recorded lows after newer GDA quotes clear claims (store: %s, expiry between pages: %s)",
    async (store, expireFirst) => {
      const firstLow = expireFirst ? 101 : 102;
      const { client, db, dispose } = await createJobsFixture(process.env.DATABASE_URL!);
      onTestFinished(dispose);
      await client`
        insert into games (igdb_id, slug, name, allowlisted, fetched_at, stale_at)
        values (9300200, 'quote-refill', 'Quote Refill Fixture', true, now(), now() + interval '1 day')`;
      await client`
        insert into game_deals (id, igdb_id, store_key, offer_key, currency, price_minor, product_url,
          observed_at, valid_until, is_discounted, historical_low_cents, is_historical_low)
        select lpad(n::text, 32, '0')::uuid, 9300200, 'steam', n::text, 'USD', 999,
          'https://store.steampowered.com/app/' || n,
          now() - interval '1 hour', now() + interval '4 days', true, 999, true
        from generate_series(1, 202) n`;

      const checkedAt = new Date(Date.now() - 60_000).toISOString();
      const repricedAt = new Date(Date.parse(checkedAt) - 60_000).toISOString();
      const batches: string[][] = [];
      const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = new URL(String(input));
        if (url.href.split("?")[0] !== "https://gda.invalid/v1/prices/steam") {
          throw new Error("Unexpected request in the GDA fixture");
        }
        const ids = url.searchParams.get("ids")!.split(",");
        batches.push(ids);
        if (expireFirst && batches.length === 1) {
          // Place expiry strictly between the two SELECTs without relying on a sleep.
          await client`update game_deals set valid_until = statement_timestamp()
            where igdb_id = 9300200 and offer_key = '1'`;
        }
        return Response.json({
          store: "steam",
          region: "us",
          items: ids.map((productId) => ({
            store: "steam",
            productId,
            prices: [
              {
                region: "us",
                status: "priced",
                checkedAt: Number(productId) < firstLow ? repricedAt : checkedAt,
                price: {
                  currency: "USD",
                  exponent: 2,
                  initialMinor: 2499,
                  finalMinor: Number(productId) < firstLow ? 1499 : 999,
                },
              },
            ],
          })),
        });
      });
      onTestFinished(() => fetcher.mockRestore());

      const bindings = {
        ...env,
        ADMIN_DB: db,
        GDA_ENABLED: "true",
        GDA_API_URL: "https://gda.invalid",
        GDA_API_KEY: "fixture",
      };
      const { deals, expiring } = await readDealsHub(
        bindings,
        { route: "/deals", requestId: undefined },
        store,
        new Request("https://example.test/deals?price=low"),
        false,
        true,
      );
      expect(batches[0]).toHaveLength(100);
      expect(deals).toHaveLength(100);
      expect(deals.map(({ id }) => Number(id.slice(-12)))).toEqual(
        Array.from({ length: 100 }, (_, index) => firstLow + index),
      );
      expect(deals.every(({ isHistoricalLow, amount }) => isHistoricalLow && amount === 9.99)).toBe(
        true,
      );
      expect(batches.map(({ length }) => length)).toEqual(expireFirst ? [100, 100] : [100, 100, 2]);
      expect(expiring).toContainEqual(
        expect.objectContaining({
          validUntil: new Date(Date.parse(repricedAt) + 72 * 3_600_000).toISOString(),
        }),
      );
    },
  );

  it("caps a store page in title and offer ID order after filtering for verified deals", async () => {
    const isolated = await createJobsFixture(process.env.DATABASE_URL!);
    const client = isolated.client;
    try {
      await client`insert into games (igdb_id, slug, name, allowlisted, fetched_at, stale_at)
        select igdb_id, slug, title, true, now(), now() + interval '24 hours'
        from (values (9010101, 'steam-shared-a', 'Shared Fixture Title'),
                     (9010102, 'steam-shared-b', 'Shared Fixture Title'),
                     (9010103, 'steam-first', 'Earlier Fixture Title')) as g(igdb_id, slug, title)`;
      await client`insert into game_deals
        (id, igdb_id, store_key, offer_key, currency, price_minor, product_url, observed_at, valid_until, is_discounted)
        select lpad(n::text, 32, '0')::uuid,
          case when n = 1004 then 9010103 else 9010101 + n % 2 end,
          'steam', n::text, 'USD', case when n = 1004 then 0 else 1999 end,
          'https://store.steampowered.com/app/1',
          now() + case when n = 3 then interval '10 minutes' else interval '-1 hour' end,
          now() + case when n = 1 then interval '-1 minute' else interval '1 hour' end,
          n not in (2, 1004)
        from generate_series(1004, 1, -1) as offers(n)`;

      const offers = await loadCatalogDeals(isolated.db, undefined, "steam");
      const offerId = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
      expect(offers.map(({ id }) => id)).toEqual([
        offerId(1004),
        ...Array.from({ length: 99 }, (_, index) => offerId(index + 4)),
      ]);
      expect(offers.slice(0, 3).map(({ slug, amount }) => [slug, amount])).toEqual([
        ["steam-first", 0],
        ["steam-shared-a", 19.99],
        ["steam-shared-b", 19.99],
      ]);
      await client`update store_affiliate_configs set enabled = false where store_key = 'steam'`;
      expect(await loadCatalogDeals(isolated.db, undefined, "steam")).toEqual([]);
    } finally {
      await isolated.dispose();
    }
  });

  it("records a store's accepted prices once and carries its low across SKUs", async () => {
    await sql`insert into games (igdb_id, slug, allowlisted) values
      (9000005, 'priced-catalog', true), (9000006, 'unverified-price', false)`;
    const now = Date.now() + 1000;
    const price = {
      igdbId: 9000005,
      offerKey: "101",
      priceMinor: 300,
      productUrl: "https://store.steampowered.com/app/101",
      discounted: true,
      validUntil: new Date(now + 600_000),
    };
    const first = new Date(now);
    const second = new Date(now + 10_000);
    expect(
      (
        await Promise.all([
          recordStorePrices(sql, "steam", first, [price]),
          recordStorePrices(sql, "steam", first, [price]),
        ])
      ).sort(),
    ).toEqual([0, 1]);
    expect(await recordStorePrices(sql, "2game", second, [price])).toBe(0);
    expect(
      await recordStorePrices(sql, "steam", second, [
        { ...price, offerKey: "102", priceMinor: 500 },
        { ...price, igdbId: 9000006, offerKey: "103" },
      ]),
    ).toBe(1);
    expect(await recordStorePrices(sql, "steam", first, [{ ...price, priceMinor: 100 }])).toBe(0);
    expect(await recordStorePrices(sql, "steam", new Date(now + 600_000), [price])).toBe(0);
    expect(
      await sql`select offer_key, historical_low_cents, is_historical_low
        from game_deals where igdb_id = 9000005 order by offer_key`,
    ).toEqual([
      { offer_key: "101", historical_low_cents: 300, is_historical_low: true },
      { offer_key: "102", historical_low_cents: 300, is_historical_low: false },
    ]);
    expect(
      await sql`select h.price_minor from game_price_history h join game_deals d on h.deal_id = d.id
        where d.igdb_id = 9000005 order by h.observed_at`,
    ).toEqual([{ price_minor: 300 }, { price_minor: 500 }]);
  });

  it("refreshes unchanged offers while appending only first prices and transitions", async () => {
    const igdbId = 9000010;
    await sql`insert into games (igdb_id, slug, allowlisted) values
      (${igdbId}, 'refreshed-catalog-price', true)`;
    const now = Date.now() + 1000;
    const observations = [300, 300, 200, 200, 300, 300].map((priceMinor, index) => ({
      observedAt: new Date(now + index * 1000),
      price: {
        igdbId,
        offerKey: "104",
        priceMinor,
        productUrl: `https://store.steampowered.com/app/104/?refresh=${index}`,
        affiliateUrl: index === 0 ? "https://example.com/offer/104" : undefined,
        discounted: index === 0,
        validUntil: new Date(now + index * 1000 + 600_000),
      },
    }));

    for (const { observedAt, price } of observations) {
      expect(await recordStorePrices(sql, "steam", observedAt, [price])).toBe(1);
      expect(
        await sql`select observed_at, valid_until, price_minor, product_url, affiliate_url,
          is_discounted from game_deals where igdb_id = ${igdbId}`,
      ).toEqual([
        {
          observed_at: observedAt,
          valid_until: price.validUntil,
          price_minor: price.priceMinor,
          product_url: price.productUrl,
          affiliate_url: price.affiliateUrl ?? null,
          is_discounted: price.discounted,
        },
      ]);
    }
    expect(
      await recordStorePrices(sql, "steam", observations[3]!.observedAt, [
        { ...observations[3]!.price, priceMinor: 100 },
      ]),
    ).toBe(0);
    expect(
      await sql`select h.observed_at, h.price_minor
        from game_price_history h join game_deals d on h.deal_id = d.id
        where d.igdb_id = ${igdbId} order by h.observed_at`,
    ).toEqual(
      [0, 2, 4].map((index) => ({
        observed_at: observations[index]!.observedAt,
        price_minor: observations[index]!.price.priceMinor,
      })),
    );
    expect(
      await sql`select historical_low_cents, is_historical_low from game_deals
        where igdb_id = ${igdbId}`,
    ).toEqual([{ historical_low_cents: 200, is_historical_low: false }]);
  });

  it("keeps a Steam discount but not a low claim that its recorded prices contradict", async () => {
    const { client, db, dispose } = await createJobsFixture(process.env.DATABASE_URL!);
    try {
      await client`insert into games (igdb_id, slug, name, allowlisted, fetched_at, stale_at) values
        (9000020, 'beaten-low', 'Beaten Low', true, now(), now() + interval '1 day'),
        (9000021, 'true-low', 'True Low', true, now(), now() + interval '1 day')`;
      const record = (
        at: Date,
        store: "steam" | "humble-bundle",
        prices: [string, number, number][],
      ) =>
        recordStorePrices(
          client,
          store,
          at,
          prices.map(([offerKey, igdbId, priceMinor]) => ({
            offerKey,
            igdbId,
            priceMinor,
            productUrl: `https://store.steampowered.com/app/${offerKey}`,
            discounted: true,
            validUntil: new Date(at.getTime() + 1_800_000),
          })),
        );
      const first = new Date();
      const second = new Date(first.getTime() + 1);
      expect(
        await record(first, "steam", [
          ["201", 9000020, 499],
          ["202", 9000021, 1499],
        ]),
      ).toBe(2);
      expect(await record(first, "humble-bundle", [["203", 9000021, 499]])).toBe(1);
      expect(
        await record(second, "steam", [
          ["201", 9000020, 999],
          ["202", 9000021, 999],
        ]),
      ).toBe(2);

      const offers = await loadDiscoveryOffers(db);
      expect(offers.map(({ slug, historicalLowMinor }) => [slug, historicalLowMinor])).toEqual([
        ["beaten-low", 499],
        ["true-low", 999],
      ]);
      const quoted = (productId: string, checkedAt: Date) => ({
        store: "steam" as const,
        productId,
        prices: [
          {
            region: "us" as const,
            status: "priced" as const,
            checkedAt: checkedAt.toISOString(),
            price: { currency: "USD", exponent: 2, initialMinor: 1999, finalMinor: 999 },
            lows: {
              currency: "USD",
              allTime: {
                finalMinor: 999,
                since: new Date(first.getTime() - 2 * 86_400_000).toISOString(),
                sinceExact: true,
              },
            },
          },
        ],
      });
      for (const checkedAt of [second, new Date(first.getTime() - 4 * 3_600_000)]) {
        const cards = await discoveryDealCards(
          {
            steamPricesBatch: async (ids) => ({
              ok: true,
              data: new Map(ids.map((id) => [id, quoted(id, checkedAt)])),
            }),
          },
          offers,
        );
        expect(cards).toMatchObject([
          { slug: "beaten-low", price: "USD\u00a09.99", recentLow: false },
          { slug: "true-low", price: "USD\u00a09.99", recentLow: true },
        ]);
      }
    } finally {
      await dispose();
    }
  });

  it("lets only moderators configure affiliate programs and audits committed settings", async () => {
    const sessions = createMemorySessionStore();
    const moderator = await cookieFor(sessions, MODERATOR);
    const member = await cookieFor(sessions, MEMBER);
    const throttleStore = vi.fn(async () => null);
    const bindings = {
      ...env,
      ADMIN_DB: fixture!.db,
      SESSION_STORE: sessions,
      THROTTLE_STORE: throttleStore,
    };
    const update = (
      body: unknown,
      options: {
        cookie?: string;
        origin?: string;
        store?: string;
        contentType?: string;
      } = {},
    ) =>
      app.request(
        `${env.APP_URL}/admin/affiliate-programs/${options.store ?? "2game"}`,
        {
          method: "PATCH",
          headers: {
            cookie: options.cookie ?? moderator,
            origin: options.origin ?? env.APP_URL,
            "content-type": options.contentType ?? "application/json",
          },
          body: JSON.stringify(body),
        },
        bindings,
      );
    const patch = {
      enabled: true,
      affiliate_tag: "affiliate-test",
      utm_template: { utm_source: "two", utm_medium: "deals" },
    };
    expect((await update(patch, { cookie: member })).status).toBe(403);
    expect((await update(patch, { origin: "https://other.example.test" })).status).toBe(403);
    expect((await update(patch, { store: "Unknown_Store" })).status).toBe(404);
    expect((await update(patch, { contentType: "text/plain" })).status).toBe(415);
    expect((await update({ utm_template: { redirect: "elsewhere" } })).status).toBe(400);
    expect(throttleStore).not.toHaveBeenCalled();
    const updated = await update(patch);
    expect(updated.status).toBe(200);
    expect(throttleStore).toHaveBeenCalledOnce();
    expect(updated.headers.get("cache-control")).toContain("no-store");
    expect(await updated.json()).toMatchObject({
      program: {
        storeKey: "2game",
        enabled: true,
        affiliateTag: patch.affiliate_tag,
        utmTemplate: patch.utm_template,
      },
    });
    expect(
      (await update({ utm_template: { utm_medium: "deals", utm_source: "two" } })).status,
    ).toBe(200);
    expect(
      await sql`select causer_id, properties from activity_log
        where description = 'admin.affiliate-programs.update' and subject_id = '2game'`,
    ).toEqual([
      {
        causer_id: MODERATOR.userId,
        properties: {
          enabled: { before: false, after: true },
          affiliateTag: { before: false, after: true },
          utmTemplate: { before: null, after: { utm_source: "two", utm_medium: "deals" } },
        },
      },
    ]);

    const template = "https://two.pxf.io/c/1/2/3?u={url_encoded}&subId1={sub_id}";
    for (const [body, store] of [
      [{ link_method: "param" }, "gog"],
      [{ link_method: "network_template", link_template: "https://evil.example/?u={url}" }, "gog"],
      [{ link_template: "x".repeat(1025) }, "gog"],
      [{ product_hosts: ["Store.Example"] }, "gog"],
      [{ link_method: "redirect" }, "gog"],
      [{ name: "New Store", link_method: "param" }, "new-store"],
      [{ name: "Bad key" }, "Bad_Key"],
      [{ name: "Renamed" }, "gog"],
      [{ enabled: true, link_method: "param", param_name: "ref" }, "gog"],
      [{ name: "Live Store", enabled: true }, "live-store"],
      [{ link_template: "https://two.sjv.io/c/1?u={url_encoded}&x=\u0000" }, "gog"],
      [{ enabled: true }, "missing-store"],
      [{ link_template: "https://shop.example/?u={url}" }, "gog"],
      [{ link_template: "https://two.sjv.io/c/1?u={url_encoded}&a={sub_id}&b={sub_id}" }, "gog"],
      [{ product_hosts: ["xn--a.example"] }, "gog"],
      [{ product_hosts: ["192.168.0.1"] }, "gog"],
      [{ product_hosts: ["shop.example"] }, "steam"],
      [{ enabled: true, link_method: "none" }, "indiegala"],
      [{ ...patch, link_method: "param", param_name: "partner" }, "indiegala"],
    ] as const)
      expect((await update(body, { store })).status).toBe(
        store === "Bad_Key" || store === "missing-store" ? 404 : 400,
      );
    expect(
      (await update({ ...patch, link_method: "param", param_name: "ref" }, { store: "indiegala" }))
        .status,
    ).toBe(200);
    expect((await update({ enabled: false }, { store: "indiegala" })).status).toBe(200);
    expect(
      await sql`select 1 from store_affiliate_configs where store_key in ('new-store', 'live-store')`,
    ).toEqual([]);
    const created = await update(
      { name: "New Store", product_hosts: ["shop.new-store.com"], affiliate_tag: "two" },
      { store: "new-store" },
    );
    expect(await created.json()).toMatchObject({
      program: { storeKey: "new-store", network: "direct", enabled: false, linkMethod: "none" },
    });
    const enabled = (await (
      await update(
        { enabled: true, link_method: "param", param_name: "ref" },
        { store: "new-store" },
      )
    ).json()) as { program: AffiliateConfig };
    expect(affiliateProductUrl("https://shop.new-store.com/p/game?x=1", enabled.program)).toBe(
      "https://shop.new-store.com/p/game?ref=two",
    );
    const wrapped = (await (
      await update(
        { link_method: "network_template", link_template: template },
        { store: "new-store" },
      )
    ).json()) as { program: AffiliateConfig };
    expect(affiliateProductUrl("https://shop.new-store.com/p/game", wrapped.program)).toBe(
      `https://two.pxf.io/c/1/2/3?u=${encodeURIComponent("https://shop.new-store.com/p/game")}&subId1=two`,
    );
    expect(
      await sql`select properties from activity_log where subject_id = 'new-store' order by id`,
    ).toEqual([
      {
        properties: {
          storeKey: { before: null, after: "new-store" },
          productHosts: { before: [], after: ["shop.new-store.com"] },
          affiliateTag: { before: false, after: true },
        },
      },
      {
        properties: {
          enabled: { before: false, after: true },
          linkMethod: { before: "none", after: "param" },
          paramName: { before: null, after: "ref" },
        },
      },
      {
        properties: {
          linkMethod: { before: "param", after: "network_template" },
          linkTemplate: { before: false, after: true },
        },
      },
    ]);
  });

  it("batches verified games with durable pacing and rate-limit backoff", async () => {
    expect(
      await sql`select count(*)::int as games, count(q.igdb_id)::int as queued
      from games g left join igdb_sync_queue q using (igdb_id)
      where g.allowlisted and g.fetched_at is null and g.igdb_id < 9000000`,
    ).toEqual([{ games: 1027, queued: 1027 }]);
    const [missing] = await sql`delete from igdb_sync_queue
      where igdb_id = (select min(igdb_id) from igdb_sync_queue) returning igdb_id`;
    if (!missing) throw new Error("Expected a queued launch game");
    await sql`update games set name = 'Cached launch game', fetched_at = now(),
      stale_at = now() + interval '24 hours' where igdb_id = ${missing.igdb_id}`;
    await enqueueMissingGameDetails(sql);
    expect(
      await sql`select igdb_id from igdb_sync_queue where igdb_id = ${missing.igdb_id}`,
    ).toEqual([missing]);
    await sql`delete from igdb_sync_queue`;
    await sql`insert into games (igdb_id, slug, allowlisted, name, fetched_at, stale_at) values
      (9000001, 'verified-catalog', true, 'Old Name', now(), now() + interval '24 hours'),
      (9000002, 'pending-catalog', true, null, null, null),
      (9000003, 'unverified-catalog', false, null, null, null)`;
    await sql`insert into igdb_sync_queue (igdb_id) values (9000001), (9000002), (9000003)`;
    const rateLimited = vi.fn(async () => ({ retryAfter: "100" }));
    const drain = () => drainIgdbQueue(sql, rateLimited, () => 0.5);
    const limited = { outcome: "rate_limited", selected: 2, hydrated: 0, deferred: 0 };
    const blocked = { outcome: "blocked", selected: 0, hydrated: 0, deferred: 0 };
    const empty = { ...blocked, outcome: "empty" };
    expect(await Promise.all([drain(), drain()])).toEqual(
      expect.arrayContaining([limited, blocked]),
    );
    expect(rateLimited).toHaveBeenCalledExactlyOnceWith([9000001, 9000002]);
    expect(await drain()).toEqual(blocked);
    expect(rateLimited).toHaveBeenCalledTimes(1);
    const state =
      () => sql`select consecutive_limits, (request_after - now() > interval '95 seconds') as delayed
      from igdb_sync_state`;
    expect(await state()).toEqual([{ consecutive_limits: 1, delayed: true }]);
    const makeDue = () =>
      sql`update igdb_sync_state set request_after = now() - interval '1 second'`;
    await makeDue();
    expect(await drain()).toEqual(limited);
    expect(await state()).toEqual([{ consecutive_limits: 2, delayed: true }]);
    await makeDue();
    const failed = vi.fn(async () => {
      throw new Error("Upstream fixture failed");
    });
    const deferred = { outcome: "deferred_failure", selected: 2, hydrated: 0, deferred: 2 };
    expect(await drainIgdbQueue(sql, failed)).toEqual(deferred);
    expect(
      await sql`select count(*)::int as total from igdb_sync_queue
        where available_at between now() + interval '59 minutes' and now() + interval '1 hour'`,
    ).toEqual([{ total: 2 }]);
    await makeDue();
    expect(await drainIgdbQueue(sql, failed)).toEqual(empty);
    expect(failed).toHaveBeenCalledExactlyOnceWith([9000001, 9000002]);
    const reopen = () =>
      sql`update igdb_sync_queue set available_at = now() where igdb_id in (9000001, 9000002)`;
    await reopen();
    const game = { ...cachedGame, igdb_id: 9000001, name: "Current Name" };
    await expect(
      drainIgdbQueue(sql, async () => ({ games: [{ ...game, name: "" }] })),
    ).resolves.toEqual(deferred);
    await makeDue();
    await reopen();
    expect(await drainIgdbQueue(sql, async () => ({ games: [game] }))).toEqual({
      outcome: "hydrated",
      selected: 2,
      hydrated: 1,
      deferred: 1,
    });
    expect(
      await sql`select name, details->'developers' as developers, steam_app_id = 42 as mapped,
        stale_at - fetched_at = interval '24 hours' as fresh
      from games where igdb_id = 9000001`,
    ).toEqual([
      { name: "Current Name", developers: ["Example Studio"], mapped: true, fresh: true },
    ]);
    expect(
      await sql`select igdb_id, available_at > now() + interval '23 hours' as delayed
      from igdb_sync_queue where igdb_id <> 9000003`,
    ).toEqual([{ igdb_id: 9000002, delayed: true }]);
    expect(await sql`select fetched_at from games where igdb_id = 9000003`).toEqual([
      { fetched_at: null },
    ]);
    await makeDue();
    await reopen();
    expect(await drainIgdbQueue(sql, async () => ({ games: [] }))).toEqual({
      outcome: "no_matches",
      selected: 1,
      hydrated: 0,
      deferred: 1,
    });
  });

  it("emits one redacted IGDB result per enabled catalog tick", async () => {
    const catalog = await createJobsFixture(process.env.DATABASE_URL!);
    const { client } = catalog;
    const url = new URL(process.env.DATABASE_URL!);
    url.searchParams.set("search_path", catalog.schemaName);
    const jobsEnv = {
      DATABASE_URL: url.href,
      IGDB_GAMES_ENABLED: "true",
      TWITCH_CLIENT_ID: "fixture-client",
      TWITCH_CLIENT_SECRET: "fixture-secret",
    } as JobsEnv;
    const tick = { cron: RECONCILE_CRON, scheduledTime: Date.now(), noRetry() {} };
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const upstream = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Fixture fetch"));
    try {
      await client`update games set allowlisted = false where allowlisted`;
      await handleIgdbScheduled({ ...tick, cron: "0 0 * * *" }, jobsEnv);
      await handleIgdbScheduled(tick, { ...jobsEnv, IGDB_GAMES_ENABLED: "false" });
      expect(info).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();

      await handleIgdbScheduled(tick, jobsEnv);
      expect(upstream).not.toHaveBeenCalled();

      await client`insert into games (igdb_id, slug, allowlisted) values (9000090, 'igdb-log', true)`;
      upstream
        .mockResolvedValueOnce(Response.json({ access_token: "fixture-token", expires_in: 600 }))
        .mockResolvedValueOnce(
          new Response(null, { status: 429, headers: { "retry-after": "120" } }),
        );
      await handleIgdbScheduled(tick, jobsEnv);

      await client`update igdb_sync_state set request_after = now() where singleton`;
      await handleIgdbScheduled(tick, jobsEnv);

      await client`update igdb_sync_state set request_after = now() where singleton`;
      await client`update igdb_sync_queue set available_at = now() where igdb_id = 9000090`;
      upstream.mockResolvedValueOnce(
        Response.json([
          { name: "catalog", result: [{ id: 9000090, name: "Fixture Game" }] },
          { name: "times", result: [] },
          { name: "editions", result: [] },
          { name: "popularity", result: [] },
        ]),
      );
      await handleIgdbScheduled(tick, jobsEnv);

      const event = "catalog.igdb.drain";
      expect(info.mock.calls).toEqual([
        [{ event, outcome: "empty", selected: 0, hydrated: 0, deferred: 0 }],
        [{ event, outcome: "rate_limited", selected: 1, hydrated: 0, deferred: 0 }],
        [{ event, outcome: "hydrated", selected: 1, hydrated: 1, deferred: 0 }],
      ]);
      expect(warn.mock.calls).toEqual([
        [{ event, outcome: "deferred_failure", selected: 1, hydrated: 0, deferred: 1 }],
      ]);
      expect(upstream).toHaveBeenCalledTimes(4);
    } finally {
      upstream.mockRestore();
      info.mockRestore();
      warn.mockRestore();
      await catalog.dispose();
    }
  });

  it("serves verified cached games and queues only authorized stale IDs", async () => {
    await sql`insert into games (igdb_id, slug, allowlisted, name, fetched_at, stale_at, steam_app_id) values
      (9000007, 'cached-allowed', true, 'Passage', now() - interval '2 days', now() - interval '1 day', 4294967295),
      (9000008, 'cached-blocked', false, 'Hidden', now() - interval '2 days', now() - interval '1 day', null)`;
    const queued: Promise<unknown>[] = [];
    const load = (slug: string) => loadCatalogGame(fixture!.db, slug, (job) => queued.push(job));
    expect(await load("made-up-game")).toBeNull();
    expect(await load("cached-blocked")).toBeNull();
    expect(queued).toHaveLength(0);
    const readOnly = await loadCatalogGame(
      fixture!.db,
      "cached-allowed",
      (job) => queued.push(job),
      { enqueueHydration: false },
    );
    expect(queued).toHaveLength(0);
    expect(
      await sql`select igdb_id from igdb_sync_queue where igdb_id in (9000007, 9000008)`,
    ).toEqual([]);
    const game = await load("cached-allowed");
    expect(game).toEqual(readOnly);
    expect(game).toEqual({
      igdbId: 9000007,
      name: "Passage",
      summary: null,
      coverUrl: null,
      platforms: [],
      genres: [],
      releaseDate: null,
      details: null,
      community: null,
      steamPopularity: null,
      steamAppId: 4294967295,
      deals: [],
      related: expect.not.arrayContaining([expect.objectContaining({ slug: "cached-blocked" })]),
    });
    await load("cached-allowed");
    await Promise.all(queued);
    expect(
      await sql`select igdb_id from igdb_sync_queue where igdb_id in (9000007, 9000008)`,
    ).toEqual([{ igdb_id: 9000007 }]);
    expect(await sql`select igdb_id from games where slug = 'made-up-game'`).toEqual([]);
  });

  it("reads the current Steam cache and eligible ranks with the catalog row", async () => {
    await sql`insert into games (igdb_id, slug, allowlisted, name, fetched_at, stale_at, details, steam_app_id)
      values
        (9000031, 'catalog-sections', true, 'Catalog Sections', now(), now() + interval '1 day', '{}', 424231),
        (9000032, 'catalog-sections-other', true, 'Other Catalog Sections', now(), now() + interval '1 day', '{}', 424232)`;
    await sql`insert into game_steam_store_details (app_id, details)
      values (424231, '{"achievements":42}'), (424232, '{"achievements":23}')`;
    await sql`insert into game_member_stats (igdb_id, scope, metric, value, source_app_id, observed_at, valid_until)
      select 9000031, scope::game_stat_scope, metric, rank, app, now(), now() + freshness
      from (values
        ('global', 'rank_steam_most_played', 3, 424231, interval '1 day'),
        ('global', 'rank_steam_top_sellers', 5, 424232, interval '1 day'),
        ('global', 'rank_igdb_popularity', 8, null, interval '-1 day'),
        ('community', 'rank_community_most_wanted', 42, null, interval '1 day'),
        ('community', 'rank_community_owned', 1001, 424231, interval '1 day')
      ) as ranks(scope, metric, rank, app, freshness)`;
    const db = fixture!.db;
    const background = vi.fn();
    const global = [{ key: "rank_steam_most_played", rank: 3 }];
    const load = (rankScope: "global" | "community") =>
      loadCatalogGame(db, "catalog-sections", background, { includeSteamStore: true, rankScope });
    expect(await load("community")).toMatchObject({
      steamStore: { appId: 424231, achievements: 42 },
      ranks: { global, community: [{ key: "rank_community_most_wanted", tier: 100 }] },
    });
    expect(await load("global")).toMatchObject({ ranks: { global, community: [] } });
    expect(
      await loadCatalogGame(db, "catalog-sections-other", background, { includeSteamStore: true }),
    ).toMatchObject({ steamStore: { appId: 424232, achievements: 23 } });
    expect(background).not.toHaveBeenCalled();
  });

  it("counts consented accounts and rounds Community totals at the publication floor", async () => {
    await sql`insert into games (igdb_id, slug, allowlisted, name, fetched_at, stale_at, details, steam_app_id)
      values (9000041, 'community-fixture', true, 'Community Fixture', now(), now() + interval '24 hours', '{}', 424242)`;
    await sql`insert into users (id, username, member)
      select 'catalog-test-' || n, 'Synthetic Member', n <= 8 from generate_series(1, 17) as n`;
    await sql`insert into member_steam_links (member_id, steam_id64, sync_opt_in, profile_public, last_synced_at)
      select 'catalog-test-' || n, (76561198000001000 + n)::text, n <> 15, n <> 16,
        case when n = 15 then null when n = 17 then now() - interval '3 days' else now() end
      from generate_series(1, 17) as n`;
    await sql`insert into member_steam_games (member_id, app_id, playtime_minutes, last_played_at)
      select 'catalog-test-' || n, 424242, 500,
        case when n <= 10 then date_trunc('month', now(), 'UTC') end
      from generate_series(1, 17) as n`;
    const steam = steamStore(fixture!.db);
    await steam.setCommunitySnapshotsOptOut("catalog-test-14", false);
    await steam.setCommunitySnapshotsOptOut("catalog-test-14", true);
    expect(await steam.profile("catalog-test-14")).toMatchObject({
      communitySnapshotsOptOut: true,
    });
    await refreshGameStats(sql);
    const totals = () => sql`select scope, metric, value::int
      from game_member_stats where igdb_id = 9000041 order by scope, metric`;
    expect(await totals()).toEqual([
      { scope: "community", metric: "owned", value: 10 },
      { scope: "community", metric: "played_this_month", value: 10 },
    ]);
    await steam.setCommunitySnapshotsOptOut("catalog-test-1", true);
    await refreshGameStats(sql);
    expect(await totals()).toEqual([
      { scope: "community", metric: "owned", value: 10 },
      { scope: "community", metric: "played_this_month", value: null },
    ]);
  });

  it("reports each scheduled snapshot from the committed Postgres result", async () => {
    const url = testDatabaseUrl(process.env.DATABASE_URL!);
    const snapshot = await createJobsFixture(url.href);
    url.searchParams.set("search_path", snapshot.schemaName);
    const jobEnv = { DATABASE_URL: url.href, IGDB_GAMES_ENABLED: "true" } as JobsEnv;
    const controller = { cron: RECONCILE_CRON, scheduledTime: Date.now(), noRetry: vi.fn() };
    const run = () => handleGameStatsScheduled(controller, jobEnv);
    const readStats = () =>
      snapshot.client`select metric, value from game_member_stats order by metric`;
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const runIds = new Set<string>();
    const expectOutcome = (
      outcome: "committed" | "empty" | "failed",
      failurePhase: "transaction" | null = null,
    ) => {
      const output = failurePhase ? warn : info;
      expect(output).toHaveBeenCalledTimes(1);
      expect(failurePhase ? info : warn).not.toHaveBeenCalled();
      const [line] = output.mock.calls[0]!;
      const record = JSON.parse(line);
      expect(record).toEqual({
        event: "game_stats.refresh",
        run_id: expect.stringMatching(
          /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
        ),
        scheduled_time_ms: controller.scheduledTime,
        outcome,
        duration_ms: expect.any(Number),
        failure_phase: failurePhase,
      });
      expect(Number.isSafeInteger(record.duration_ms)).toBe(true);
      expect(record.duration_ms).toBeGreaterThanOrEqual(0);
      expect(runIds.has(record.run_id)).toBe(false);
      runIds.add(record.run_id);
      output.mockClear();
    };
    try {
      await run();
      expectOutcome("empty");
      expect(await readStats()).toEqual([]);

      const client = snapshot.client;
      await client`insert into games (igdb_id, slug, allowlisted, steam_app_id)
        values (9000042, 'snapshot-fixture', true, 424242)`;
      await client`create function reject_snapshot_commit() returns trigger language plpgsql as $$
        begin
          raise warning 'private fixture notice 9000042';
          raise exception 'private fixture game 9000042';
        end;
        $$`;
      await client`create constraint trigger snapshot_commit_failure after insert on game_member_stats
        deferrable initially deferred for each row execute function reject_snapshot_commit()`;

      await expect(run()).rejects.toThrow("private fixture game 9000042");
      expectOutcome("failed", "transaction");
      expect(log).not.toHaveBeenCalled();
      expect(await readStats()).toEqual([]);

      await client`drop trigger snapshot_commit_failure on game_member_stats`;
      await run();
      expectOutcome("committed");
      const suppressed = [
        { metric: "owned", value: null },
        { metric: "played_this_month", value: null },
      ];
      expect(await readStats()).toEqual(suppressed);

      await client`update game_member_stats set observed_at = now() + interval '1 minute'`;
      await run();
      expectOutcome("empty");
      expect(await readStats()).toEqual(suppressed);

      await client`update game_member_stats set observed_at = to_timestamp(0)`;
      await run();
      expectOutcome("committed");
      expect(
        await client`select count(*)::int as refreshed from game_member_stats
          where observed_at > to_timestamp(0)`,
      ).toEqual([{ refreshed: 2 }]);
      expect(controller.noRetry).not.toHaveBeenCalled();
    } finally {
      info.mockRestore();
      warn.mockRestore();
      log.mockRestore();
      await snapshot.dispose();
    }
  });

  it("browses published games by public counts, release and name", async () => {
    await sql`insert into games (igdb_id, slug, allowlisted, name, fetched_at, stale_at, release_date, steam_app_id)
      values (9000071, 'browse-a', true, 'Browse Alpha', now(), now() + interval '1 day', '2020-01-01', 51),
        (9000072, 'browse-b', true, 'Browse Beta', now(), now() + interval '1 day', '2024-06-01', 52),
        (9000073, 'browse-c', true, 'Browse Gamma', now(), now() + interval '1 day', null, 53),
        (9000074, 'browse-d', false, 'Browse Delta', now(), now() + interval '1 day', null, 54),
        (9000075, 'browse-e', true, 'Browse Epsilon', now(), now() + interval '1 day', null, 55),
        (9000076, 'browse-f', true, 'Browse Zulu', now(), now() + interval '1 day', null, 56)`;
    await sql`insert into game_member_stats (igdb_id, scope, metric, value, source_app_id, observed_at, valid_until)
      values (9000071, 'community', 'owned', 26, 51, now(), now() + interval '1 day'),
        (9000071, 'community', 'played_this_month', 9, 51, now(), now() + interval '1 day'),
        (9000072, 'community', 'owned', 29, 52, now(), now() + interval '1 day'),
        (9000073, 'community', 'owned', 30, 53, now(), now() + interval '1 day'),
        (9000074, 'community', 'owned', 500, 54, now(), now() + interval '1 day'),
        (9000075, 'community', 'owned', 100, 99, now(), now() + interval '1 day'),
        (9000076, 'community', 'owned', 9, 56, now(), now() + interval '1 day')`;
    const browse = async (sort: GamesIndexSort, community = true) => {
      const games = [];
      for (let page = 1; ; page++) {
        const result = await listGamesIndex(fixture!.db, { sort, page, community });
        games.push(...result.games);
        if (!result.hasNext) break;
      }
      return games.filter((game) => game.slug.startsWith("browse-"));
    };
    const popular = await browse("popular");
    expect(popular.map(({ slug, community }) => [slug, community])).toEqual([
      ["browse-c", { owned: 30 }],
      ["browse-a", { owned: 25 }],
      ["browse-b", { owned: 25 }],
      ["browse-e", null],
      ["browse-f", null],
    ]);
    expect((await browse("release")).map(({ slug }) => slug)).toEqual([
      "browse-b",
      "browse-a",
      "browse-e",
      "browse-c",
      "browse-f",
    ]);
    const hidden = await browse("popular", false);
    expect(hidden.map(({ slug }) => slug)).toEqual([
      "browse-a",
      "browse-b",
      "browse-e",
      "browse-c",
      "browse-f",
    ]);
    expect(hidden.every(({ community }) => community === null)).toBe(true);
  });

  it("filters by the exact positive share of fresh reviews for the current Steam app", async () => {
    const isolated = await createJobsFixture(process.env.DATABASE_URL!);
    try {
      await isolated.db.transaction(async (db) => {
        await db.execute(query`truncate games, game_steam_apps cascade`);
        // Keep the two boundary reviews at the same age on every browse request.
        await db.execute(query`create temporary view game_steam_apps
          (app_id, review_total, review_positive, reviews_fetched_at) as
          values (1, 2000000000, 1599999999, now()),
            (2, 2000000000, 1600000000, statement_timestamp() - interval '24 hours' + interval '1 microsecond'),
            (3, 2000000000, 1600000001, now()),
            (4, 1, 1, now()), (5, 1, 0, now()), (6, 0, 0, now()),
            (7, 1, 1, statement_timestamp() - interval '24 hours'),
            (8, 1, 1, now() - interval '25 hours'),
            (9, 1, 1, null), (10, null, null, now()), (11, 1, null, now())`);
        await db.execute(query`insert into games (igdb_id, slug, name, allowlisted, fetched_at, stale_at, steam_app_id)
          select id, slug, case when hydrated then slug end, published,
            case when hydrated then now() end, case when hydrated then now() + interval '1 day' end, app_id
          from (values
            (1, 'below', true, true, 1), (2, 'exact', true, true, 2), (3, 'above', true, true, 3),
            (4, 'perfect', true, true, 4), (5, 'zero-positive', true, true, 5), (6, 'zero-reviews', true, true, 6),
            (7, 'at-cutoff', true, true, 7), (8, 'stale', true, true, 8), (9, 'no-timestamp', true, true, 9),
            (10, 'no-counts', true, true, 10), (11, 'no-positive-count', true, true, 11),
            (12, 'no-summary', true, true, 12), (13, 'no-app', true, true, null),
            (14, 'unpublished', false, true, 4), (15, 'unhydrated', true, false, 4)
          ) as fixture(id, slug, published, hydrated, app_id)`);

        const slugs = async (filters: GamesFilters = {}) =>
          (
            await listGamesIndex(db, { sort: "name", page: 1, community: false, filters })
          ).games.map(({ slug }) => slug);
        expect(await slugs()).toHaveLength(13);
        expect(await slugs({ reviewBand: 0 })).toEqual([
          "above",
          "below",
          "exact",
          "perfect",
          "zero-positive",
        ]);
        expect(await slugs({ reviewBand: 80 })).toEqual(["above", "exact", "perfect"]);
        expect(await slugs({ reviewBand: 81 })).toEqual(["perfect"]);
        expect(await slugs({ reviewBand: 100 })).toEqual(["perfect"]);

        await db.execute(query`update games set steam_app_id = 12 where slug = 'perfect'`);
        expect(await slugs({ reviewBand: 100 })).toEqual([]);
      });
    } finally {
      await isolated.dispose();
    }
  });

  it("reads public Community counts only for displayed name and release cards", async () => {
    const isolated = await createJobsFixture(process.env.DATABASE_URL!);
    const client = isolated.client;
    const execute = vi.spyOn(isolated.db, "execute");
    type Plan = {
      "Relation Name"?: string;
      "Actual Loops": number;
      Plans?: Plan[];
    };
    const statScans = (plan: Plan): number[] => [
      ...(plan["Relation Name"] === "game_member_stats" ? [plan["Actual Loops"]] : []),
      ...(plan.Plans ?? []).flatMap(statScans),
    ];
    const explainBrowse = async () => {
      const [statement] = execute.mock.lastCall!;
      const [row] = await isolated.db.execute<{ "QUERY PLAN": { Plan: Plan }[] }>(query`
        EXPLAIN (ANALYZE, FORMAT JSON) ${typeof statement === "string" ? query.raw(statement) : statement}
      `);
      return statScans(row!["QUERY PLAN"][0]!.Plan);
    };
    try {
      await client`insert into games
        (igdb_id, slug, name, allowlisted, fetched_at, stale_at, release_date, steam_app_id, genres)
        select 9900000 + n, 'browse-plan-' || lpad(n::text, 3, '0'),
          'Game ' || lpad((n / 2)::text, 3, '0'),
          n <> 99, now(), now() + interval '1 day',
          case n % 3 when 1 then date '2024-06-01' when 2 then date '2024-01-01' end,
          9900000 + n, case when n = 98 then '{Racing}'::text[] else '{Browse fixture}'::text[] end
        from generate_series(1, 99) n order by n desc`;
      await client`insert into game_member_stats
        (igdb_id, scope, metric, value, source_app_id, observed_at, valid_until)
        select igdb_id, 'community', metric, value, source_app_id, now(), valid_until
        from games cross join lateral (values
          ('owned', 29, steam_app_id, now() + interval '1 day'),
          ('played_this_month', case when igdb_id % 4 = 0 then 9 else 12 end,
            case when igdb_id % 4 = 1 then 9900100 else steam_app_id end,
            case when igdb_id % 4 = 2 then now() - interval '1 day' else now() + interval '1 day' end)
        ) stat(metric, value, source_app_id, valid_until)
        where igdb_id between 9900001 and 9900099`;
      await client`insert into game_deals
        (igdb_id, store_key, offer_key, currency, price_minor, product_url, observed_at, valid_until)
        select igdb_id, 'steam', igdb_id::text, 'USD', price_minor,
          'https://store.steampowered.com/app/' || igdb_id, now(), now() + interval '1 day'
        from (values (9900001, 299), (9900002, 599)) offers(igdb_id, price_minor)`;
      await client`analyze games`;
      await client`analyze game_member_stats`;

      const eligible = Array.from({ length: 97 }, (_, i) => i + 1);
      const releaseDates = [null, "2024-06-01", "2024-01-01"];
      const filters = { genre: ["Browse fixture"] };
      for (const sort of ["name", "release"] as const) {
        const ordered =
          sort === "name"
            ? eligible
            : [1, 2, 0].flatMap((group) => eligible.filter((n) => n % 3 === group));
        for (const page of [1, 2, 3, 4, 5, 6]) {
          const expected = ordered.slice((page - 1) * 24, page * 24);
          const result = await listGamesIndex(isolated.db, {
            sort,
            page,
            community: true,
            filters,
          });
          const scans = await explainBrowse();
          expect(
            scans.reduce((total, loops) => total + loops, 0),
            `${sort} page ${page}`,
          ).toBe(expected.length);
          expect(result.hasNext).toBe(page < 5);
          const cards = result.games.map(({ slug, releaseDate, community }) => ({
            slug,
            releaseDate,
            community,
          }));
          expect(cards).toEqual(
            expected.map((n) => ({
              slug: `browse-plan-${String(n).padStart(3, "0")}`,
              releaseDate: releaseDates[n % 3],
              community: n % 4 === 3 ? { owned: 25, played_this_month: 10 } : { owned: 25 },
            })),
          );
        }
        const hidden = await listGamesIndex(isolated.db, {
          sort,
          page: 2,
          community: false,
          filters,
        });
        expect(await explainBrowse()).toEqual([]);
        expect(hidden.hasNext).toBe(true);
        expect(hidden.games.map(({ slug, community }) => [slug, community])).toEqual(
          ordered.slice(24, 48).map((n) => [`browse-plan-${String(n).padStart(3, "0")}`, null]),
        );

        for (const priceFilters of [{ priceMaxCents: 499 }, { ...filters, priceMaxCents: 499 }]) {
          const priced = await listGamesIndex(isolated.db, {
            sort,
            page: 1,
            community: true,
            deals: true,
            filters: priceFilters,
          });
          expect(priced.games.map(({ slug, community }) => [slug, community])).toEqual([
            ["browse-plan-001", { owned: 25 }],
          ]);
          expect(priced.hasNext).toBe(false);
        }
      }
    } finally {
      execute.mockRestore();
      await isolated.dispose();
    }
  });

  it("reads priced browse pages in one statement with the two-statement results", async () => {
    const statements: string[] = [];
    const base = 9_400_000;
    const { client, db, dispose } = await createMemberDataFixture(process.env.DATABASE_URL!, {
      onStatement: (statement) => statements.push(statement),
    });
    try {
      await client`insert into games (igdb_id, slug, name, allowlisted, fetched_at, stale_at, steam_app_id)
        select n + ${base}::int, 'card-' || lpad(n::text, 2, '0'), 'Card ' || lpad(least(n, 25)::text, 2, '0'),
          true, now(), now() + interval '1 day', n
        from generate_series(1, ${GAMES_INDEX_PAGE_SIZE + 2}::int) as n`;
      await client`insert into game_member_stats (igdb_id, scope, metric, value, source_app_id, observed_at, valid_until)
        values (${base + 1}, 'community', 'owned', 13, 1, now(), now() + interval '1 day'),
          (${base + 2}, 'community', 'owned', 9, 2, now(), now() + interval '1 day')`;
      await client`insert into game_deals (igdb_id, store_key, offer_key, currency, price_minor, product_url, observed_at, valid_until)
        values (${base + 1}, 'steam', 'valid-usd', 'USD', 399, 'https://store.steampowered.com/app/1', now(), now() + interval '1 day'),
          (${base + 1}, 'steam', 'bad-link', 'USD', 1, 'https://invalid.example/app/1', now(), now() + interval '1 day'),
          (${base + 3}, 'steam', 'gbp-only', 'GBP', 99, 'https://store.steampowered.com/app/3', now(), now() + interval '1 day'),
          (${base + 25}, 'steam', 'free', 'USD', 0, 'https://store.steampowered.com/app/25', now(), now() + interval '1 day')`;
      await client`insert into game_deals (id, igdb_id, store_key, offer_key, currency, price_minor, product_url, observed_at, valid_until)
        select ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, ${base + 2}, 'steam',
          'capped-' || n, case when n <= 100 then 'GBP' else 'USD' end, 99,
          'https://store.steampowered.com/app/2', now(), now() + interval '1 day'
        from generate_series(1, 101) as n`;

      const capped = await loadCatalogDeals(db, "card-02");
      expect(capped).toHaveLength(100);
      expect(capped.every(({ currency }) => currency === "GBP")).toBe(true);

      const cards = Array.from({ length: GAMES_INDEX_PAGE_SIZE + 2 }, (_, i) => i + 1);
      // Price order: free, the unlinkable and capped offers, then games with no USD price.
      const byPrice = [25, 1, 2, ...cards.slice(2, 24), 26];
      for (const [sort, community, order] of [
        ["popular", true, cards],
        ["popular", false, cards],
        ["price", true, byPrice],
        ["price", false, byPrice],
      ] as const) {
        for (const page of [1, 2]) {
          const options = { sort, page, community, deals: true };
          statements.length = 0;
          const baseline = await listGamesIndex(db, options);
          const prices = await db.execute<{ slug: string; card_offers: CardOffer[] | null }>(query`
            SELECT slug, ${gameCardOffers(query`game.igdb_id`)} AS card_offers FROM games game
            WHERE slug IN (${query.join(
              baseline.games.map(({ slug }) => query`${slug}`),
              query`, `,
            )})`);
          expect(statements).toHaveLength(2);
          const pricesBySlug = new Map(
            prices.map(({ slug, card_offers }) => [slug, lowestVerifiedUsdPrice(card_offers)]),
          );
          for (const { slug } of baseline.games) {
            const usd = (await loadCatalogDeals(db, slug)).filter((d) => d.currency === "USD");
            const shown = usd.length
              ? Math.min(...usd.map((d) => Math.round(d.amount * 100)))
              : null;
            expect([slug, pricesBySlug.get(slug)]).toEqual([slug, shown]);
          }

          statements.length = 0;
          const result = await listGamesIndex(db, { ...options, includeCardPrices: true });
          expect(statements).toHaveLength(1);
          const [statement = ""] = statements;
          const paged = statement.slice(
            statement.indexOf("SELECT slug, name"),
            statement.lastIndexOf(") page"),
          );
          expect(paged).toContain("OFFSET");
          expect(paged).not.toContain("json_agg(offer)");
          expect(paged.includes("game_deals"), "only the price sort reads offers to page").toBe(
            sort === "price",
          );
          expect(statement).toContain("g.igdb_id = page.igdb_id");
          expect(result).toEqual({
            games: baseline.games.map((game) => ({
              ...game,
              priceUsdCents: pricesBySlug.get(game.slug),
            })),
            hasNext: page === 1,
          });
          expect(
            result.games.map((game) => [game.slug, game.priceUsdCents, game.community]),
          ).toEqual(
            order
              .slice((page - 1) * GAMES_INDEX_PAGE_SIZE, page * GAMES_INDEX_PAGE_SIZE)
              .map((n) => [
                `card-${String(n).padStart(2, "0")}`,
                n === 1 ? 399 : n === 25 ? 0 : null,
                community && n === 1 ? { owned: 10 } : null,
              ]),
          );
        }
      }
      statements.length = 0;
      const off = await listGamesIndex(db, {
        sort: "popular",
        page: 1,
        community: false,
        includeCardPrices: true,
      });
      expect(off.games.every(({ priceUsdCents }) => priceUsdCents === null)).toBe(true);
      expect(statements).toHaveLength(1);
      expect(statements[0]).not.toMatch(/game_deals|store_affiliate_configs/);
    } finally {
      await dispose();
    }
  });

  it("filters published games by live USD price, release, labels, ratings, critics and length", async () => {
    const details = (
      pegi: string,
      esrb: string,
      critic: number | null,
      main: number | null,
      themes: string[],
    ) =>
      JSON.stringify({
        ageRatings: [
          { organization: "PEGI", rating: pegi },
          { organization: "ESRB", rating: esrb },
        ],
        critics: critic === null ? null : { score: critic },
        timeToBeat: main === null ? null : { main: main * 3600 },
        themes,
      });
    await sql`insert into games (igdb_id, slug, allowlisted, name, fetched_at, stale_at, release_date, platforms, genres, details)
      values (9000081, 'filter-a', true, 'Filter A', now(), now() + interval '1 day', current_date - 10, '{PC}', '{RPG}', ${details("Three", "E", 90, 8, ["Fantasy"])}::text::jsonb),
        (9000082, 'filter-b', true, 'Filter B', now(), now() + interval '1 day', current_date + 30, '{PS5}', '{Indie}', ${details("PEGI 18", "X", 70, 40, [])}::text::jsonb),
        (9000083, 'filter-c', true, 'Filter C', now(), now() + interval '1 day', '2019-05-01', '{PC,PS5}', '{RPG,Indie}', ${details("12", "T", null, null, ["Horror"])}::text::jsonb),
        (9000084, 'filter-d', true, 'Filter D', now(), now() + interval '1 day', current_date + 60, '{}', '{}', null)`;
    await sql`update store_affiliate_configs set enabled = false where store_key = '2game'`;
    await sql`insert into game_deals (igdb_id, store_key, offer_key, currency, price_minor, product_url, observed_at, valid_until, historical_low_cents, is_historical_low)
      values (9000081, 'steam', 'f-a', 'USD', 399, 'https://store.steampowered.com/app/1', now(), now() + interval '1 day', 299, false),
        (9000081, 'steam', 'f-a2', 'USD', 1200, 'https://store.steampowered.com/app/1', now(), now() + interval '1 day', 1200, true),
        (9000083, 'steam', 'f-c', 'GBP', 99, 'https://store.steampowered.com/app/3', now(), now() + interval '1 day', null, false),
        (9000082, 'steam', 'f-b', 'USD', 0, 'https://store.steampowered.com/app/2', now(), now() + interval '1 day', null, false),
        (9000083, 'steam', 'f-c', 'USD', 199, 'https://store.steampowered.com/app/3', now() - interval '2 days', now() - interval '1 day', null, false),
        (9000083, 'steam', 'f-c-future', 'USD', 99, 'https://store.steampowered.com/app/3', now() + interval '1 day', now() + interval '2 days', null, false),
        (9000083, '2game', 'f-c', 'USD', 100, 'https://2game.com/c', now(), now() + interval '1 day', null, false),
        (9000084, 'steam', 'f-d', 'USD', 0, 'https://store.steampowered.com/app/4', now(), now() + interval '1 day', null, false),
        (9000084, 'steam', 'f-d', 'GBP', 1999, 'https://store.steampowered.com/app/4', now(), now() + interval '1 day', null, false)`;
    try {
      const slugs = async (filters: GamesFilters, sort: GamesIndexSort = "name", deals = true) =>
        (
          await listGamesIndex(fixture!.db, { sort, page: 1, community: false, filters, deals })
        ).games
          .map(({ slug }) => slug)
          .filter((slug) => slug.startsWith("filter-"));
      expect(await slugs({}, "price")).toEqual(["filter-b", "filter-d", "filter-a", "filter-c"]);
      expect(await slugs({ priceMaxCents: 499 }, "price")).toEqual([
        "filter-b",
        "filter-d",
        "filter-a",
      ]);
      expect(await slugs({ priceMaxCents: 499 }, "price", false)).toEqual([]);
      expect(await slugs({ priceMinCents: 500, priceMaxCents: 1500 }, "price")).toEqual([]);
      expect(await slugs({ priceMinCents: 500, priceMaxCents: 1500, historicalLow: true })).toEqual(
        ["filter-a"],
      );
      expect(await slugs({ genre: ["RPG"], priceMaxCents: 499 }, "price")).toEqual(["filter-a"]);
      expect(await slugs({ q: "fIlTeR a", priceMaxCents: 499 }, "price")).toEqual(["filter-a"]);
      await sql`insert into game_member_stats (igdb_id, scope, metric, value, observed_at, valid_until)
        values (9000083, 'global', 'rank_steam_peak_players', 1, now(), now() + interval '1 day'),
          (9000084, 'global', 'rank_steam_peak_players', 2, now(), now() + interval '1 day'),
          (9000081, 'global', 'rank_steam_peak_players', 3, now(), now() + interval '1 day')`;
      expect(await slugs({ priceMaxCents: 499 }, "most-played")).toEqual([
        "filter-d",
        "filter-a",
        "filter-b",
      ]);
      expect(await slugs({ genre: ["RPG"], priceMaxCents: 499 }, "most-played")).toEqual([
        "filter-a",
      ]);
      expect(await slugs({ priceMinCents: 100, historicalLow: true })).toEqual(["filter-a"]);
      expect(await slugs({ priceMaxCents: 499, historicalLow: true })).toEqual([]);
      expect(await slugs({ when: "new" })).toEqual(["filter-a"]);
      expect(await slugs({ preorder: true }, "soonest")).toEqual(["filter-d"]);
      expect(await slugs({ preorder: true, priceMaxCents: 0 }, "price")).toEqual(["filter-d"]);
      const all = ["filter-a", "filter-b", "filter-c", "filter-d"];
      expect(await slugs({}, "soonest")).toEqual(["filter-b", "filter-d", "filter-a", "filter-c"]);
      expect(await slugs({ releasedFrom: 2019, releasedTo: 2019 })).toEqual(["filter-c"]);
      expect(await slugs({ platform: ["PS5"], genre: ["RPG", "Indie"] })).toEqual(all.slice(1, 3));
      expect(await slugs({ tag: ["Horror", "Sci-fi"] })).toEqual(["filter-c"]);
      expect(await slugs({ tag: ["Fantasy"], platform: ["PS5"] })).toEqual([]);
      expect(await slugs({ tag: ["Fantasy"], platform: ["PC"] })).toEqual(["filter-a"]);
      expect(await slugs({ age: 12 })).toEqual(["filter-a"]);
      expect(await slugs({ age: 3 })).toEqual(["filter-a"]);
      expect(await slugs({ age: 16, genre: ["RPG"], platform: ["PC"] })).toEqual([
        "filter-a",
        "filter-c",
      ]);
      expect(await slugs({ age: 18 })).toEqual(all.slice(0, 3));
      expect(await slugs({ critic: 85 }, "critic")).toEqual(["filter-a"]);
      expect(await slugs({}, "critic")).toEqual(all);
      expect(await slugs({ ttbHours: 10 })).toEqual(["filter-a"]);

      await sql`insert into game_deals (igdb_id, store_key, offer_key, currency, price_minor, product_url, observed_at, valid_until)
        values (9000081, 'steam', 'f-bad-link', 'USD', 1, 'https://invalid.example/app/1', now(), now() + interval '1 day'),
          (9000083, 'steam', 'f-future', 'USD', 1, 'https://store.steampowered.com/app/3', now() + interval '1 hour', now() + interval '1 day')`;
      const filteredCards = async (filters: GamesFilters) => {
        const { games } = await listGamesIndex(fixture!.db, {
          sort: "price",
          page: 1,
          community: false,
          filters,
          deals: true,
          includeCardPrices: true,
        });
        return games
          .filter(({ slug }) => slug.startsWith("filter-"))
          .map(({ slug, priceUsdCents }) => [slug, priceUsdCents]);
      };
      expect(await filteredCards({ priceMaxCents: 1 })).toEqual([
        ["filter-b", 0],
        ["filter-d", 0],
        ["filter-a", 399],
      ]);
      expect(
        await filteredCards({ genre: ["RPG"], priceMinCents: 500, historicalLow: true }),
      ).toEqual([["filter-a", 399]]);
    } finally {
      await sql`delete from game_deals where igdb_id between 9000081 and 9000084`;
      await sql`delete from games where igdb_id between 9000081 and 9000084`;
    }
  });

  it("probes collection eligibility with browse parity and a one-row unsorted plan", async () => {
    const isolated = await createJobsFixture(process.env.DATABASE_URL!);
    const { client, db } = isolated;
    try {
      await client`insert into games (igdb_id, slug, name, allowlisted, fetched_at, stale_at, release_date, details)
        select 9300000 + n, 'plan-game-' || n, 'Plan Game ' || n, true, now(), now() + interval '24 hours', current_date - 1,
          '{"critics":{"score":85}}'::jsonb from generate_series(1, 64) n`;
      await client`insert into games (igdb_id, slug, name, allowlisted, fetched_at, stale_at, release_date)
        values (9300065, 'plan-unlisted', 'Unlisted', false, now(), now() + interval '24 hours', current_date + 1),
               (9300066, 'plan-unfetched', null, true, null, null, current_date + 1)`;
      await client`insert into game_deals
        (igdb_id, store_key, offer_key, currency, price_minor, product_url, observed_at, valid_until)
        select igdb_id, 'steam', 'plan-' || igdb_id, 'USD', case when igdb_id <= 9300064 then 499 else 0 end,
          'https://store.steampowered.com/app/1', now(), now() + interval '1 day'
        from games where igdb_id between 9300001 and 9300066`;
      await client`insert into game_deals
        (igdb_id, store_key, offer_key, currency, price_minor, product_url, observed_at, valid_until)
        values (9300001, 'steam', 'foreign', 'GBP', 0, 'https://store.steampowered.com/app/1', now(), now() + interval '1 day'),
          (9300001, 'steam', 'expired', 'USD', 0, 'https://store.steampowered.com/app/1', now() - interval '2 days', now() - interval '1 day')`;
      await client`analyze games`;
      await client`analyze game_deals`;

      const execute = vi.spyOn(db, "execute");
      const latestPlan = async () => {
        const statement = execute.mock.calls.at(-1)?.[0];
        if (!(statement instanceof SQL)) throw new Error("Expected a catalog SQL statement");
        const rows = await db.execute<{ "QUERY PLAN": { Plan: { "Actual Rows": number } }[] }>(
          query`EXPLAIN (ANALYZE, FORMAT JSON) ${statement}`,
        );
        return rows[0]!["QUERY PLAN"][0]!.Plan;
      };
      for (const [preset, { sort, filters }] of Object.entries(GAMES_PRESETS)) {
        const browse = await listGamesIndex(db, {
          sort,
          page: 1,
          community: false,
          filters,
          deals: true,
        });
        const measurePlan = preset === "popular" || preset === "under-5";
        const browsePlan = measurePlan ? await latestPlan() : undefined;
        const eligible = await hasGamesIndexMatch(db, filters, true);
        expect(eligible, preset).toBe(browse.games.length > 0);
        expect(eligible, preset).toBe(!["free", "upcoming", "preorders"].includes(preset));
        if (browsePlan) {
          const probePlan = await latestPlan();
          expect(browsePlan["Actual Rows"], preset).toBe(25);
          expect(probePlan["Actual Rows"], preset).toBe(1);
          if (preset === "under-5") expect(JSON.stringify(browsePlan)).toContain('"Sort Key"');
          expect(JSON.stringify(probePlan), preset).not.toContain('"Sort Key"');
        }
      }
      expect(await hasGamesIndexMatch(db, GAMES_PRESETS["under-5"].filters, false)).toBe(false);
    } finally {
      await isolated.dispose();
    }
  });

  it("reads distinct filterable themes only from published catalog games", async () => {
    await sql`insert into games (igdb_id, slug, allowlisted, name, fetched_at, stale_at, details)
      values (9000091, 'themes-first', true, 'First', now(), now() + interval '1 day', '{"themes":["Test Theme", 3, " padded"]}'),
        (9000092, 'themes-second', true, 'Second', now(), now() + interval '1 day', '{"themes":["Test Theme", "Another Theme"]}'),
        (9000093, 'themes-hidden', false, 'Hidden', now(), now() + interval '1 day', '{"themes":["Hidden Theme"]}'),
        (9000094, 'themes-unfetched', true, null, null, null, '{"themes":["Unfetched Theme"]}'),
        (9000095, 'themes-old-shape', true, 'Old shape', now(), now() + interval '1 day', '{"themes":{"Old Theme":true}}')`;
    try {
      const themes = await listPublishedGameThemes(fixture!.db);
      expect(themes.filter((theme) => theme.endsWith(" Theme")).sort()).toEqual([
        "Another Theme",
        "Test Theme",
      ]);
      expect(themes).not.toContain(" padded");
      expect(themes).not.toContain("padded");
      expect(themes).not.toContain("3");
    } finally {
      await sql`delete from games where igdb_id between 9000091 and 9000095`;
    }
  });

  it("matches published games with a positive main-story estimate within the playtime budget", async () => {
    await sql`insert into games (igdb_id, slug, name, allowlisted, fetched_at, stale_at, genres, details)
      select id, slug, slug, published, now(), now() + interval '1 day', '{Playtime fixture}', detail::jsonb
      from (values
        (9000110, 'playtime-at-cap', true, '{"timeToBeat":{"main":3600,"extras":7200}}'),
        (9000111, 'playtime-over-cap', true, '{"timeToBeat":{"main":3601}}'),
        (9000112, 'playtime-zero', true, '{"timeToBeat":{"main":0}}'),
        (9000113, 'playtime-extras-only', true, '{"timeToBeat":{"extras":900}}'),
        (9000114, 'playtime-missing', true, '{}'),
        (9000115, 'playtime-no-estimate', true, '{"timeToBeat":null}'),
        (9000116, 'playtime-unpublished', false, '{"timeToBeat":{"main":900}}'),
        (9000117, 'playtime-under-cap', true, '{"timeToBeat":{"main":900}}')
      ) as sample(id, slug, published, detail)`;
    try {
      const slugs = async (filters: GamesFilters) => {
        const { games } = await listGamesIndex(fixture!.db, {
          sort: "name",
          page: 1,
          community: false,
          filters: { genre: ["Playtime fixture"], ...filters },
        });
        return games.map(({ slug }) => slug);
      };
      expect(await slugs({ ttbHours: 1 })).toEqual(["playtime-at-cap", "playtime-under-cap"]);
      expect(await slugs({})).toEqual([
        "playtime-at-cap",
        "playtime-extras-only",
        "playtime-missing",
        "playtime-no-estimate",
        "playtime-over-cap",
        "playtime-under-cap",
        "playtime-zero",
      ]);
    } finally {
      await sql`delete from games where igdb_id between 9000110 and 9000117`;
    }
  });

  it("matches literal title substrings case-insensitively within published filtered games", async () => {
    const term = "%_\\Q";
    await sql`insert into games (igdb_id, slug, allowlisted, name, fetched_at, stale_at, platforms)
      values (9000085, 'title-search-pc', true, ${`Title Search ${term} PC`}, now(), now() + interval '1 day', '{PC}'),
        (9000086, 'title-search-mac', true, ${`Title Search ${term} Mac`}, now(), now() + interval '1 day', '{Mac}'),
        (9000087, 'title-search-hidden', false, ${`Title Search ${term} Hidden`}, now(), now() + interval '1 day', '{PC}'),
        (9000088, 'title-search-percent', true, ${"Title Search X_\\Q"}, now(), now() + interval '1 day', '{PC}'),
        (9000089, 'title-search-underscore', true, ${"Title Search %X\\Q"}, now(), now() + interval '1 day', '{PC}'),
        (9000090, 'title-search-backslash', true, 'Title Search %_Q', now(), now() + interval '1 day', '{PC}')`;
    try {
      const slugs = async (filters: GamesFilters) =>
        (
          await listGamesIndex(fixture!.db, { sort: "name", page: 1, community: false, filters })
        ).games.map(({ slug }) => slug);
      const q = `sEaRcH ${term}`;
      expect(await slugs({ q })).toEqual(["title-search-mac", "title-search-pc"]);
      expect(await slugs({ q, platform: ["PC"] })).toEqual(["title-search-pc"]);
      expect(await slugs({ q, platform: ["Linux"] })).toEqual([]);
    } finally {
      await sql`delete from games where igdb_id between 9000085 and 9000090`;
    }
  });

  it("applies the critic floor with platform and sort before paginating", async () => {
    const platform = "Critic fixture PC";
    await sql`insert into games (igdb_id, slug, allowlisted, name, fetched_at, stale_at, platforms, details)
      select 9000100 + n, 'critic-fixture-' || n, true, 'Critic ' || lpad(n::text, 2, '0'),
        now(), now() + interval '1 day', array[platform],
        case when score is not null then jsonb_build_object('critics', jsonb_build_object('score', score)) end
      from (
        select n, ${platform}::text as platform, 85 as score from generate_series(1, 24) as rated(n)
        union all values (25, ${platform}, 100), (26, ${platform}, 84), (27, ${platform}, null), (28, 'Other platform', 100)
      ) as ratings`;
    try {
      const browse = async (sort: GamesIndexSort, page: number, critic?: number) => {
        const { games, hasNext } = await listGamesIndex(fixture!.db, {
          sort,
          page,
          community: false,
          filters: { platform: [platform], critic },
        });
        return { slugs: games.map(({ slug }) => slug), hasNext };
      };
      const first = await browse("critic", 1, 85);
      expect(first.slugs).toEqual([
        "critic-fixture-25",
        ...Array.from({ length: 23 }, (_, i) => `critic-fixture-${i + 1}`),
      ]);
      expect(first.hasNext).toBe(true);
      expect(await browse("critic", 2, 85)).toEqual({
        slugs: ["critic-fixture-24"],
        hasNext: false,
      });
      expect(await browse("name", 2, 85)).toEqual({
        slugs: ["critic-fixture-25"],
        hasNext: false,
      });
      expect(await browse("critic", 2)).toEqual({
        slugs: ["critic-fixture-24", "critic-fixture-26", "critic-fixture-27"],
        hasNext: false,
      });
    } finally {
      await sql`delete from games where igdb_id between 9000101 and 9000128`;
    }
  });

  it("filters by the cached Verified rating for each published game's current Steam app", async () => {
    try {
      await sql`insert into games
        (igdb_id, slug, name, allowlisted, fetched_at, stale_at, steam_app_id, platforms)
        select 9100000 + n, 'deck-' || lpad(n::text, 2, '0'),
          case when n <> 33 then 'Deck ' || lpad(n::text, 2, '0') end,
          n <> 32, case when n <> 33 then now() end,
          case when n <> 33 then now() + interval '1 day' end,
          case when n <> 30 then 1900000000 + n end,
          case when n = 1 then '{Mac}'::text[] else '{PC}'::text[] end
        from generate_series(1, 33) as n`;
      await sql`insert into game_steam_store_details (app_id, details, fetched_at, refresh_after)
        select 1900000000 + n,
          case when n = 29 then null else jsonb_build_object('deck', case n
            when 26 then 'playable' when 27 then 'unsupported' when 28 then null else 'verified'
          end) end,
          now() - interval '2 days', now() - interval '1 day'
        from generate_series(1, 33) as n where n <> 31`;
      const browse = (page: number, filters: GamesFilters = { deck: "verified" }) =>
        listGamesIndex(fixture!.db, { sort: "name", page, community: false, filters });
      const first = await browse(1);
      expect(first.games.map(({ slug }) => slug)).toEqual(
        Array.from({ length: 24 }, (_, i) => `deck-${String(i + 1).padStart(2, "0")}`),
      );
      expect(first.hasNext).toBe(true);
      const second = await browse(2);
      expect(second.games.map(({ slug }) => slug)).toEqual(["deck-25"]);
      expect(second.hasNext).toBe(false);
      const macFilters: GamesFilters = { deck: "verified", platform: ["Mac"] };
      expect((await browse(1, macFilters)).games.map(({ slug }) => slug)).toEqual(["deck-01"]);

      await sql`update games set steam_app_id = 1900000026 where igdb_id = 9100001`;
      expect((await browse(1, macFilters)).games).toEqual([]);
    } finally {
      await sql`delete from games where igdb_id between 9100001 and 9100033`;
      await sql`delete from game_steam_store_details where app_id between 1900000001 and 1900000033`;
    }
  });

  it("links published games that share the most genres, never itself or unpublished games", async () => {
    await sql`insert into games (igdb_id, slug, allowlisted, name, genres, fetched_at, stale_at) values
      (9000011, 'related-source', true, 'Source', '{Puzzle,Indie}', now(), now() + interval '1 day'),
      (9000012, 'related-both', true, 'Both', '{Indie,Puzzle}', now(), now() + interval '1 day'),
      (9000014, 'related-hidden', false, 'Hidden', '{Puzzle,Indie}', now(), now() + interval '1 day')`;
    const tied = Array.from({ length: 7 }, (_, n) => `related-one-${n}`);
    for (const [n, slug] of tied.entries()) {
      await sql`insert into games (igdb_id, slug, allowlisted, name, genres, fetched_at, stale_at)
        values (${9000020 + n}, ${slug}, true, ${`One ${n}`}, '{Indie}', now(), now() + interval '1 day')`;
    }
    await sql`insert into games (igdb_id, slug, allowlisted, genres) values (9000015, 'related-unfetched', true, '{Puzzle,Indie}')`;
    const game = await loadCatalogGame(fixture!.db, "related-source", vi.fn());
    const md5 = (slug: string) => createHash("md5").update(`related-source/${slug}`).digest("hex");
    const expected = tied.sort((a, b) => md5(a).localeCompare(md5(b))).slice(0, 5);
    expect(game!.related.map(({ slug }) => slug)).toEqual(["related-both", ...expected]);
    expect(game!.related[0]).toEqual({ slug: "related-both", name: "Both" });

    const hashOrder = await sql<{ slug: string; name: string }[]>`
      select slug, name from games
      where allowlisted and fetched_at is not null and slug <> 'related-source'
      order by md5('related-source/' || slug)`;
    const fallbacks = hashOrder.filter(({ slug }) => slug !== "related-both");
    await sql`update games set genres = '{Puzzle}' where slug = 'related-source'`;
    const sparse = await loadCatalogGame(fixture!.db, "related-source", vi.fn());
    expect(sparse!.related).toEqual([
      { slug: "related-both", name: "Both" },
      ...fallbacks.slice(0, 5),
    ]);

    await sql`update games set genres = '{Puzzle,NULL,NULL}' where slug in ('related-source', 'related-both')`;
    await sql`update games set genres = '{NULL,NULL}' where slug = 'related-one-0'`;
    const withNull = await loadCatalogGame(fixture!.db, "related-source", vi.fn());
    expect(withNull!.related).toEqual([
      { slug: "related-both", name: "Both" },
      { slug: "related-one-0", name: "One 0" },
      ...fallbacks.filter(({ slug }) => slug !== "related-one-0").slice(0, 4),
    ]);

    await sql`update games set genres = '{}' where slug = 'related-source'`;
    const missing = await loadCatalogGame(fixture!.db, "related-source", vi.fn());
    expect(missing!.related).toEqual(hashOrder.slice(0, 6));
  });

  it("preserves the six related links and bounds ranking work on a catalog-sized fixture", async () => {
    const isolated = await createJobsFixture(process.env.DATABASE_URL!);
    const client = isolated.client;
    const execute = vi.spyOn(isolated.db, "execute");
    const previousRanking = query`(
      SELECT coalesce(json_agg(json_build_object('slug', r.slug, 'name', r.name)
        ORDER BY r.shared_genres DESC, r.tie_breaker), '[]'::json)
      FROM (SELECT other.slug, other.name,
          CASE WHEN other.genres && game.genres OR EXISTS (
            SELECT FROM unnest(game.genres) AS genre WHERE genre IS NULL
          ) THEN cardinality(ARRAY(SELECT unnest(other.genres) INTERSECT SELECT unnest(game.genres)))
          ELSE 0 END AS shared_genres,
          md5(game.slug || '/' || other.slug) AS tie_breaker
        FROM games other
        WHERE other.allowlisted AND other.fetched_at IS NOT NULL AND other.igdb_id <> game.igdb_id
        ORDER BY shared_genres DESC, tie_breaker LIMIT 6) r)`;
    const selectRelated = (ranking: SQL, slug: string) => query`
      SELECT ${ranking} AS related FROM games game WHERE game.allowlisted AND game.slug = ${slug}`;
    type PlanNode = {
      Alias?: string;
      "Actual Loops": number;
      "Actual Rows": number;
      "Rows Removed by Filter"?: number;
      "Sort Key"?: string[];
      "Sort Method"?: string;
      Plans?: PlanNode[];
    };
    type Explain = { Plan: PlanNode; "Execution Time": number };
    const nodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodes)];
    const rows = (node: PlanNode) => node["Actual Rows"] * node["Actual Loops"];
    const profile = async (statement: SQL) => {
      const sample = async () => {
        const [row] = await isolated.db.execute<{ "QUERY PLAN": [Explain] }>(
          query`EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${statement}`,
        );
        return row!["QUERY PLAN"][0];
      };
      const plans = [await sample(), await sample(), await sample()];
      const plan = nodes(plans[1]!.Plan);
      const scans = plan.filter((node) => node.Alias?.startsWith("other"));
      const rankingSorts = plan.filter((node) =>
        node["Sort Key"]?.some((key) => key.includes("md5(")),
      );
      return {
        scannedRows: scans.reduce(
          (total, node) =>
            total + rows(node) + (node["Rows Removed by Filter"] ?? 0) * node["Actual Loops"],
          0,
        ),
        sortInputRows: rankingSorts.reduce((total, sort) => total + rows(sort.Plans![0]!), 0),
        fullSortRows: rankingSorts
          .filter((sort) => sort["Sort Method"] !== "top-N heapsort")
          .reduce((total, sort) => total + rows(sort.Plans![0]!), 0),
        medianMs: plans.map((plan) => plan["Execution Time"]).sort((a, b) => a - b)[1],
      };
    };

    try {
      await client`insert into games (igdb_id, slug, allowlisted, name, genres, fetched_at, stale_at, details)
        select 9100000 + n, 'catalog-related-' || n, n % 23 <> 0, 'Fixture game ' || n,
          case
            when n = 1 then array['Rare', 'Rare']
            when n = 2 then array['Rare']
            when n = 3 then array[null]::text[]
            when n % 50 = 0 then array['Adventure', 'RPG', 'RPG']
            when n % 10 = 0 then array['Adventure', 'Genre ' || n % 25]
            when n % 17 = 0 then array['RPG']
            else array['Genre ' || n % 25]
          end,
          now(), now() + interval '1 day', '{}'::jsonb
        from generate_series(1, 150000) as n`;
      await client`insert into games (igdb_id, slug, allowlisted, name, genres, fetched_at, stale_at, details)
        values (9300001, 'related-common', true, 'Common', '{Adventure,RPG,RPG}', now(), now() + interval '1 day', '{}'),
          (9300002, 'related-sparse', true, 'Sparse', '{Rare}', now(), now() + interval '1 day', '{}'),
          (9300003, 'related-missing', true, 'Missing', '{}', now(), now() + interval '1 day', '{}'),
          (9300004, 'related-null', true, 'Null genre', '{NULL}', now(), now() + interval '1 day', '{}'),
          (9300005, 'related-hidden-rare', false, 'Hidden', '{Rare}', now(), now() + interval '1 day', '{}'),
          (9300006, 'related-unfetched-rare', true, null, '{Rare}', null, null, null)`;
      await client`vacuum (analyze) games`;

      for (const kind of ["common", "sparse", "missing", "null"]) {
        const slug = `related-${kind}`;
        const before = selectRelated(previousRanking, slug);
        const after = selectRelated(relatedGames, slug);
        const [baseline] = await isolated.db.execute<{ related: { slug: string; name: string }[] }>(
          before,
        );
        execute.mockClear();
        const game = await loadCatalogGame(isolated.db, slug, vi.fn());
        expect(execute).toHaveBeenCalledTimes(1);
        expect(game?.related).toHaveLength(6);
        expect(game?.related).toEqual(baseline!.related);
        if (kind === "null") continue;

        const previous = await profile(before);
        const current = await profile(after);
        console.info("Related Games fixture plan", { kind, previous, current });
        expect(current.fullSortRows).toBeLessThanOrEqual(6);
        if (kind === "common") {
          expect(current.scannedRows).toBeLessThan(previous.scannedRows);
          expect(current.sortInputRows).toBeLessThan(previous.sortInputRows);
        }
      }
    } finally {
      execute.mockRestore();
      await isolated.dispose();
    }
  });

  it("serializes concurrent announcement claims and counts only acquired sends", async () => {
    const store = pgReconciliationStore(sql);
    const key = crypto.randomUUID();
    const queuedAt = new Date();
    const claim = () => store.claimAnnouncement(key, "fixture-channel", queuedAt);
    for (let attempts = 1; attempts <= CALL_INTERNAL_ACTION.tries; attempts++) {
      const claims = await Promise.all([claim(), claim()]);
      expect(claims.map((claim) => claim.kind).sort()).toEqual(["claimed", "sending"]);
      expect(claims[0]).toMatchObject({ attempts, claimUntil: expect.any(Date) });
      expect(claims[1]).toMatchObject({ attempts });
      if (attempts > 1)
        expect(await store.finishAnnouncement(key, attempts - 1, "closed")).toBe(false);
      if (attempts < CALL_INTERNAL_ACTION.tries) {
        expect(await store.finishAnnouncement(key, attempts, retry)).toBe(true);
        await advanceRetry(key);
        expect(await store.claimAnnouncement(key, "other-channel", queuedAt)).toEqual(unavailable);
      }
    }
    const attempts = CALL_INTERNAL_ACTION.tries;
    await expect(store.finishAnnouncement(key, attempts, retry)).rejects.toThrow(
      "Invalid announcement claim settlement",
    );
    expect(await claim()).toMatchObject({ kind: "sending", attempts });
    const jobId = crypto.randomUUID();
    await pgQueueLedger(sql).enqueued({
      jobId,
      kind: "announcement",
      key: null,
      availableAt: queuedAt,
    });
    expect(await store.finishAnnouncement(key, attempts, { done: true, jobId })).toBe(true);
    expect(await claim()).toMatchObject({ kind: "closed", attempts });
    expect(await sql`select 1 from queue_jobs where job_id = ${jobId}`).toEqual([]);
    expect(await store.finishAnnouncement(key, attempts - 1, retry)).toBe(false);
  });

  it("holds duplicate announcements until the committed retry deadline", async () => {
    const store = pgReconciliationStore(sql);
    const key = crypto.randomUUID();
    const queuedAt = new Date();
    const claim = () => store.claimAnnouncement(key, "fixture-channel", queuedAt);
    expect(await claim()).toMatchObject({ kind: "claimed", attempts: 1 });
    expect(await store.finishAnnouncement(key, 1, retry)).toBe(true);

    const [[current], ...duplicates] = await Promise.all([
      sql`select send_attempts, claim_until > clock_timestamp() + interval '110 seconds' as delayed
        from announcement_send_claims where idempotency_key = ${key}`,
      claim(),
      claim(),
    ]);
    expect(current).toEqual({ send_attempts: 1, delayed: true });
    for (const duplicate of duplicates) {
      if (duplicate.kind !== "waiting") throw new Error("expected a retry deadline");
      expect(duplicate.attempts).toBe(1);
      expect(duplicate.retryInSeconds).toBeGreaterThan(110);
      expect(duplicate.retryInSeconds).toBeLessThanOrEqual(120);
    }

    await advanceRetry(key);
    const due = await Promise.all([claim(), claim()]);
    expect(due.map((result) => result.kind).sort()).toEqual(["claimed", "sending"]);
    for (const result of due) expect(result).toMatchObject({ attempts: 2 });
  });

  it("admits the maximum integer retry delay and rejects invalid bounds", async () => {
    const store = pgReconciliationStore(sql);
    const key = crypto.randomUUID();
    const claim = () => store.claimAnnouncement(key, "fixture-channel", new Date());
    expect(await claim()).toMatchObject({ kind: "claimed", attempts: 1 });
    for (const retryInSeconds of [0, 1.5, 86_401])
      await expect(store.finishAnnouncement(key, 1, { retryInSeconds })).rejects.toThrow(
        "Invalid announcement claim settlement",
      );
    expect(await store.finishAnnouncement(key, 1, { retryInSeconds: 86_400 })).toBe(true);
    const waiting = await claim();
    if (waiting.kind !== "waiting") throw new Error("expected a retry deadline");
    expect(waiting.retryInSeconds).toBeGreaterThan(86_390);
    expect(waiting.retryInSeconds).toBeLessThanOrEqual(86_400);
  });

  it("does not count a rejected database reservation", async () => {
    const key = crypto.randomUUID();
    const store = pgReconciliationStore(sql);
    const queuedAt = new Date();
    const claim = () => store.claimAnnouncement(key, "fixture-channel", queuedAt);
    expect(await claim()).toMatchObject({ kind: "claimed", attempts: 1 });
    expect(await store.finishAnnouncement(key, 1, retry)).toBe(true);
    await advanceRetry(key);
    await sql`alter table announcement_send_claims add constraint fixture_reject_second_send
      check (send_attempts <> 2) not valid`;
    try {
      await expect(claim()).rejects.toMatchObject({ code: "23514" });
    } finally {
      await sql`alter table announcement_send_claims drop constraint fixture_reject_second_send`;
    }
    expect(await claim()).toMatchObject({ kind: "claimed", attempts: 2 });
  });

  it("does not reopen an announcement whose lease expires behind a lock-only holder", async () => {
    const key = crypto.randomUUID();
    const store = pgReconciliationStore(sql);
    await sql`insert into announcement_send_claims (idempotency_key, channel_alias, send_attempts, state, claim_until)
      values (${key}, 'fixture-channel', 1, 'sending', clock_timestamp() + interval '1 second')`;
    let markLocked!: () => void;
    const locked = new Promise<void>((resolve) => {
      markLocked = resolve;
    });
    const settling = locked.then(() => store.finishAnnouncement(key, 1, retry));
    const holding = sql.begin(async (tx) => {
      const [holder] = await tx<{ pid: number; claim_until: Date }[]>`
        select pg_backend_pid() as pid, claim_until
        from announcement_send_claims where idempotency_key = ${key} for update`;
      if (!holder) throw new Error("Missing fixture claim to lock");
      const { pid, claim_until } = holder;
      markLocked();
      await expect
        .poll(
          async () => {
            const rows =
              await sql`select 1 from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))
          and clock_timestamp() < ${claim_until}::timestamptz`;
            return rows.length;
          },
          { timeout: 750, interval: 10 },
        )
        .toBe(1);
      await tx`select pg_sleep_until(${claim_until}::timestamptz + interval '5 milliseconds')`;
    });
    const [settled] = await Promise.all([settling, holding]);
    expect(settled).toBe(false);
    expect(await store.claimAnnouncement(key, "fixture-channel", new Date())).toMatchObject({
      kind: "abandoned",
      attempts: 1,
    });
  });

  it("keeps a failed hard stop fenced and recovers an abandoned claim without wire diagnostics", async () => {
    const key = crypto.randomUUID();
    const store = pgReconciliationStore(sql);
    const queuedAt = new Date();
    const claim = () => store.claimAnnouncement(key, "fixture-channel", queuedAt);
    const evidence = { lastCode: "needs_reconciliation", lastStatus: 409 };
    expect(await claim()).toMatchObject({ kind: "claimed", attempts: 1 });
    await expect(store.recordAnnouncement(key, 1, null)).rejects.toThrow("claim changed");
    await sql`insert into bot_reconciliation_intents (idempotency_key, verb, subject, attempts)
      values (${key}, 'event.upsert', 'fixture-event', 1)`;
    await expect(store.recordAnnouncement(key, 1, evidence)).rejects.toThrow(
      "not an open matching intent",
    );
    expect(await claim()).toMatchObject({ kind: "sending", attempts: 1 });
    await sql`delete from bot_reconciliation_intents where idempotency_key = ${key}`;
    await sql`update announcement_send_claims set claim_until = now() - interval '31 days'
      where idempotency_key = ${key}`;
    expect(await claim()).toMatchObject({ kind: "abandoned", attempts: 1 });
    expect(await store.finishAnnouncement(key, 1, retry)).toBe(false);
    await expect(store.recordAnnouncement(key, 1, evidence)).rejects.toThrow("claim changed");
    await store.recordAnnouncement(key, 1, null);
    expect(await claim()).toMatchObject({ kind: "closed", attempts: 1 });
    const [saved] = await sql`select verb, subject, attempts, last_code, last_status
      from bot_reconciliation_intents where idempotency_key = ${key}`;
    expect(saved).toEqual({
      verb: "announcement.post",
      subject: "fixture-channel",
      attempts: 1,
      last_code: null,
      last_status: null,
    });
    expect(await store.pruneClosedAnnouncements()).toBe(0);
    expect(await store.resolve(key, "123", "not_applied", async () => {})).toBe(true);
    expect(await store.pruneClosedAnnouncements()).toBe(1);
    expect(await claim()).toEqual(unavailable);
  });

  it("commits hard-stop diagnostics and never reacquires a pruned original carrier", async () => {
    const key = crypto.randomUUID();
    const retired = crypto.randomUUID();
    const store = pgReconciliationStore(sql);
    expect(await store.claimAnnouncement(key, "fixture-channel", new Date())).toMatchObject({
      kind: "claimed",
    });
    await store.recordAnnouncement(key, 1, { lastCode: "needs_reconciliation", lastStatus: 409 });
    const [saved] =
      await sql`select last_code, last_status from bot_reconciliation_intents where idempotency_key = ${key}`;
    expect(saved).toEqual({ last_code: "needs_reconciliation", last_status: 409 });
    const sending = crypto.randomUUID();
    const retryable = crypto.randomUUID();
    await sql`insert into announcement_send_claims (idempotency_key, channel_alias, send_attempts, state, claim_until)
      values (${retired}, 'fixture-channel', 1, 'closed', now() - interval '31 days'),
        (${sending}, 'fixture-channel', 1, 'sending', now() - interval '31 days'),
        (${retryable}, 'fixture-channel', 1, 'retryable', now() - interval '31 days')`;
    await sql`insert into announcement_send_claims (idempotency_key, channel_alias, send_attempts, state, claim_until)
      select gen_random_uuid(), 'fixture-channel', 1, 'closed', now() - interval '32 days'
      from generate_series(1, 1000)`;
    expect(await store.pruneClosedAnnouncements()).toBe(1000);
    await sql.begin(async (tx) => {
      const [clock] = await tx<{ expiry: Date; enqueued: Date }[]>`
        select now() + interval '750 milliseconds' as expiry,
        now() + interval '750 milliseconds' - interval '720 hours' as enqueued`;
      if (!clock) throw new Error("Missing fixture transaction time");
      await tx`select pg_sleep_until(${clock.expiry}::timestamptz + interval '5 milliseconds')`;
      expect(await store.pruneClosedAnnouncements()).toBe(1);
      const { claimAnnouncement } = pgReconciliationStore(tx as unknown as postgres.Sql);
      expect(await claimAnnouncement(retired, "fixture-channel", clock.enqueued)).toEqual(
        unavailable,
      );
    });
    expect(
      await sql`select state from announcement_send_claims
      where idempotency_key in (${sending}, ${retryable}) order by state`,
    ).toEqual([{ state: "retryable" }, { state: "sending" }]);
  });

  it("closes the original claim during consumer reconciliation and acks its duplicate", async () => {
    const key = crypto.randomUUID();
    const body = {
      kind: "announcement",
      idempotencyKey: key,
      action: { channelKey: "fixture-channel", body: "synthetic" },
    };
    const timestamp = new Date();
    const postAnnouncement = vi.fn(
      async (): Promise<BotFailure> => ({
        ok: false,
        code: "needs_reconciliation",
        status: 409,
        retryable: true,
        retryAfterSeconds: null,
        requestId: null,
        message: "synthetic",
      }),
    );
    const deps = {
      bot: { postAnnouncement } as unknown as BotClient,
      events: {} as EventStore,
      lock: pgUniqueLock(sql),
      ledger: pgQueueLedger(sql),
      announcementClaims: pgReconciliationStore(sql),
    };
    for (const attempts of [1, 2]) {
      const message = { body, attempts, timestamp, ack: vi.fn(), retry: vi.fn() };
      await consume({ messages: [message] }, deps);
      expect(message.ack).toHaveBeenCalledOnce();
      expect(message.retry).not.toHaveBeenCalled();
    }
    expect(postAnnouncement).toHaveBeenCalledExactlyOnceWith(body.action, key);
    expect(
      await sql`select state from announcement_send_claims where idempotency_key = ${key}`,
    ).toEqual([{ state: "closed" }]);
  });

  it("recovers missing hard-stop evidence only for a matching unresolved attempt", async () => {
    const store = pgReconciliationStore(sql);
    const evidence = { lastCode: "needs_reconciliation", lastStatus: 409 };
    for (const resolved of [false, true]) {
      const key = crypto.randomUUID();
      await store.claimAnnouncement(key, "fixture-channel", new Date());
      await sql`update announcement_send_claims set claim_until = now()
        where idempotency_key = ${key}`;
      await store.recordAnnouncement(key, 1, null);
      if (resolved) expect(await store.resolve(key, "123", "confirmed", async () => {})).toBe(true);
      const read = () => sql`select last_code, last_status from bot_reconciliation_intents
        where idempotency_key = ${key}`;

      expect(await store.recoverAnnouncement(key, 2, evidence, null)).toBe(false);
      expect(await read()).toEqual([{ last_code: null, last_status: null }]);
      expect(await store.recoverAnnouncement(key, 1, evidence, null)).toBe(false);
      expect(
        await store.recoverAnnouncement(
          key,
          1,
          { lastCode: "upstream_timeout", lastStatus: 503 },
          null,
        ),
      ).toBe(false);
      expect(await read()).toEqual([
        resolved
          ? { last_code: null, last_status: null }
          : { last_code: "needs_reconciliation", last_status: 409 },
      ]);
    }
  });

  it.each([false, true])("settles a tracked hard stop, lease expired=%s", async (expired) => {
    const store = pgReconciliationStore(sql);
    const key = crypto.randomUUID();
    const jobId = crypto.randomUUID();
    const now = new Date();
    await pgQueueLedger(sql).enqueued({ jobId, kind: "announcement", key: null, availableAt: now });
    expect(await store.claimAnnouncement(key, "fixture-channel", now)).toMatchObject({
      kind: "claimed",
    });
    if (expired)
      await sql`update announcement_send_claims set claim_until = clock_timestamp()
        where idempotency_key = ${key}`;
    expect(
      await store.recoverAnnouncement(
        key,
        1,
        { lastCode: "needs_reconciliation", lastStatus: 409 },
        jobId,
      ),
    ).toBe(true);
    expect(await store.claimAnnouncement(key, "fixture-channel", now)).toMatchObject({
      kind: "closed",
    });
    expect(await sql`select 1 from queue_jobs where job_id = ${jobId}`).toEqual([]);
    expect(await sql`select reason from queue_failed_jobs where job_id = ${jobId}`).toEqual([
      { reason: "announcement.post requires reconciliation" },
    ]);
    expect(
      await sql`select last_code, last_status from bot_reconciliation_intents
      where idempotency_key = ${key}`,
    ).toEqual([{ last_code: "needs_reconciliation", last_status: 409 }]);
  });

  it("never admits a pruned original carrier after the fall clock change", async () => {
    await sql.begin(async (tx) => {
      const key = crypto.randomUUID();
      await tx`select set_config('search_path', quote_ident(current_schema()) || ', pg_catalog', true)`;
      await tx`set local time zone 'America/New_York'`;
      await tx`create function statement_timestamp() returns timestamptz stable language sql
        as $$ select current_setting('fixture.clock')::timestamptz $$`;
      await tx`insert into announcement_send_claims values (${key}, 'fixture-channel', 1, 'closed', '2026-10-02 01:58:30-04')`;
      const dst = pgReconciliationStore(tx as unknown as postgres.Sql);
      await tx`set local fixture.clock = '2026-11-01 01:59:50-04'`;
      expect(await dst.pruneClosedAnnouncements()).toBe(1);
      await tx`set local fixture.clock = '2026-11-01 01:00:10-05'`;
      const queuedAt = new Date("2026-10-02T01:58:00-04:00");
      expect(await dst.claimAnnouncement(key, "fixture-channel", queuedAt)).toEqual(unavailable);
      await tx`drop function statement_timestamp()`;
    });
  });

  it("returns filtered, ordered reconciliation windows at both limits", async ({
    onTestFinished,
  }) => {
    const windowFixture = await createJobsFixture(process.env.DATABASE_URL!);
    onTestFinished(() => windowFixture.dispose());
    const sql = windowFixture.client;
    const reads = pgReconciliationReads(sql);
    const key = (n: number) => `00000000-0000-0000-0000-${n.toString().padStart(12, "0")}`;
    const keys = (start: number, count: number) =>
      Array.from({ length: count }, (_, i) => key(start + i));
    const resultKeys = (rows: Awaited<ReturnType<typeof reads.listOpen>>) =>
      rows.map((row) => row.idempotencyKey);

    expect(await reads.listOpen()).toEqual([]);
    expect(await reads.listResolved()).toEqual([]);
    await sql`insert into bot_reconciliation_intents
      (idempotency_key, verb, subject, first_seen_at, resolved_at, attempts)
      select ('00000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid,
        'event.upsert', 'event:42', '2026-01-02'::timestamptz, null, 1
      from generate_series(1, 100) as n`;
    await sql`insert into bot_reconciliation_intents
      (idempotency_key, verb, subject, first_seen_at, resolved_at, attempts)
      select ('00000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid,
        'event.upsert', 'event:42', '2026-01-02'::timestamptz, '2026-01-02'::timestamptz, 1
      from generate_series(201, 250) as n`;
    expect(resultKeys(await reads.listOpen())).toEqual(keys(1, 100));
    expect(resultKeys(await reads.listResolved())).toEqual(keys(201, 50));

    await sql`insert into bot_reconciliation_intents
      (idempotency_key, verb, subject, first_seen_at, resolved_at, attempts) values
      (${key(101)}::uuid, 'event.upsert', 'event:42', '2026-01-01'::timestamptz, null, 1),
      (${key(251)}::uuid, 'event.upsert', 'event:42', '2026-01-02'::timestamptz, '2026-01-03'::timestamptz, 1)`;
    expect(resultKeys(await reads.listOpen())).toEqual([key(101), ...keys(1, 99)]);
    expect(resultKeys(await reads.listResolved())).toEqual([key(251), ...keys(201, 49)]);
  });

  it("returns exact Dates from both reconciliation clients regardless of DateStyle", async ({
    onTestFinished,
  }) => {
    const dateFixture = await createJobsFixture(process.env.DATABASE_URL!);
    onTestFinished(() => dateFixture.dispose());
    const sql = dateFixture.client;
    const openKey = "00000000-0000-0000-0002-000000000001";
    const resolvedKey = "00000000-0000-0000-0002-000000000002";
    const firstSeenAt = "2026-12-17T09:10:11.123+02:00";
    const lastAttemptAt = "2026-12-18T10:11:12.456+02:00";
    const resolvedAt = "2026-12-19T11:12:13.789999+02:00";
    await sql`insert into bot_reconciliation_intents
      (idempotency_key, verb, subject, attempts, first_seen_at, last_attempt_at, resolved_at) values
      (${openKey}::uuid, 'event.upsert', 'event:42', 1, ${firstSeenAt}, ${lastAttemptAt}, null),
      (${resolvedKey}::uuid, 'event.upsert', 'event:43', 1, ${firstSeenAt}, ${lastAttemptAt}, ${resolvedAt})`;

    const actor = "100000000000000112";
    const injected = await reconciliationServiceFor({ ...env, ADMIN_DB: dateFixture.db }, actor);
    const timestamps = {
      firstSeenAt: new Date("2026-12-17T07:10:11.123Z"),
      lastAttemptAt: new Date("2026-12-18T08:11:12.456Z"),
    };
    const open = { ...timestamps, idempotencyKey: openKey, resolvedAt: null };
    const resolved = {
      ...timestamps,
      idempotencyKey: resolvedKey,
      resolvedAt: new Date("2026-12-19T09:12:13.789Z"),
    };
    for (const [client, service] of [
      [sql, reconciliationService(sql, actor)],
      [dateFixture.db.$client, injected!],
    ] as const) {
      for (const dateStyle of ["ISO, MDY", "SQL, DMY"]) {
        await client`select set_config('DateStyle', ${dateStyle}, false)`;
        expect(await service.get(openKey)).toMatchObject(open);
        expect(await service.get(resolvedKey)).toMatchObject(resolved);
        expect(await service.listOpen()).toEqual([expect.objectContaining(open)]);
        expect(await service.listResolved()).toEqual([expect.objectContaining(resolved)]);
        expect(await client`show DateStyle`).toEqual([{ DateStyle: dateStyle }]);
      }
    }
  });

  it("records moderator access, resolves once under contention, and refuses failed receipts", async () => {
    const key = (n: number) => `00000000-0000-0000-0001-${n.toString().padStart(12, "0")}`;
    const actor = "100000000000000111";
    const service = reconciliationService(sql, actor);
    await sql`insert into bot_reconciliation_intents (idempotency_key, verb, subject, attempts)
      values (${key(1)}::uuid, 'event.upsert', 'event:42', 1),
        (${key(2)}::uuid, 'event.upsert', 'event:43', 1)`;

    expect(await service.get(key(1))).toMatchObject({ idempotencyKey: key(1), resolvedAt: null });
    expect(await service.get(key(3))).toBeNull();
    expect(
      (
        await Promise.all([
          service.resolve(key(1), "confirmed"),
          service.resolve(key(1), "confirmed"),
        ])
      ).sort(),
    ).toEqual(["resolved", "unchanged"]);
    expect(await service.get(key(1))).toMatchObject({
      idempotencyKey: key(1),
      resolution: "confirmed",
    });
    const receipts = await sql`select subject_id, description from activity_log
      where causer_id = ${actor} and subject_type = 'bot_reconciliation_intents'`;
    expect(receipts.filter((row) => row.description === "bot-reconciliation.read")).toEqual(
      expect.arrayContaining([{ description: "bot-reconciliation.read", subject_id: null }]),
    );
    expect(receipts.filter((row) => row.description === "bot-reconciliation.resolve")).toEqual([
      { description: "bot-reconciliation.resolve", subject_id: key(1) },
    ]);

    await sql`alter table activity_log add constraint test_refuse_reconciliation_receipt
      check (subject_type <> 'bot_reconciliation_intents') not valid`;
    try {
      const receiptViolation = {
        code: "23514",
        constraint_name: "test_refuse_reconciliation_receipt",
      };
      await expect(service.get(key(2))).rejects.toMatchObject(receiptViolation);
      await expect(service.resolve(key(2), "not_applied")).rejects.toMatchObject(receiptViolation);
      expect(await pgReconciliationReads(sql).get(key(2))).toMatchObject({
        idempotencyKey: key(2),
        resolvedAt: null,
        resolution: null,
      });
    } finally {
      await sql`alter table activity_log drop constraint test_refuse_reconciliation_receipt`;
    }
  });

  async function waitForAdvisoryHeld(name: string): Promise<void> {
    const [keyRow] = await sql<{ k: string }[]>`
      select hashtextextended(${name}, 0)::text as k`;
    const signed = BigInt(keyRow!.k);
    const unsigned = signed >= 0n ? signed : signed + (1n << 64n);
    const high = Number(unsigned >> 32n);
    const low = Number(unsigned & 0xffffffffn);
    const deadline = performance.now() + 2000;
    for (;;) {
      const [held] = await sql<{ n: number }[]>`
        select count(*)::int as n from pg_locks
        where locktype = 'advisory' and granted
          and classid::bigint = ${high} and objid::bigint = ${low}
          and pid <> pg_backend_pid()`;
      if (held!.n > 0) return;
      if (performance.now() >= deadline)
        throw new Error("first flight did not hold the advisory lock");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  it("overlapping cron invocations single-flight, and the lock frees afterwards", async () => {
    const name = own("test-flight");
    const flight = pgSingleFlight(sql);
    let running = 0,
      maxRunning = 0,
      runs = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const job = async () => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      runs++;
      await gate;
      running--;
    };
    const first = flight(name, job);
    let second = false;
    try {
      await waitForAdvisoryHeld(name);
      second = await flight(name, job);
    } finally {
      release();
      await Promise.allSettled([first]);
    }
    expect(await first).toBe(true);
    expect(second).toBe(false);
    expect(runs).toBe(1);
    expect(maxRunning).toBe(1);
    expect(await flight(name, async () => {})).toBe(true);
  });

  it("different jobs do not block each other", async () => {
    const flight = pgSingleFlight(sql);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const nameA = own("a");
    const a = flight(nameA, () => gate);
    try {
      await waitForAdvisoryHeld(nameA);
      expect(await flight(own("b"), async () => {})).toBe(true);
    } finally {
      release();
      await Promise.allSettled([a]);
    }
    await a;
  });

  describe("reserved transaction", () => {
    let single: JobsFixture | undefined;
    beforeAll(async () => {
      single = await createJobsFixture(process.env.DATABASE_URL!, { max: 1 });
      const { migrate } = await import("../src/sessions");
      await migrate(single.client as unknown as Parameters<typeof migrate>[0]);
    });
    afterAll(async () => {
      await single?.dispose();
    });

    it("flight body queries run on the reserved tx (no max:1 deadlock)", async () => {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const ran = await Promise.race([
          pgSingleFlight(single!.client)(own("prune"), async (db) => {
            const stores = pgPruneStores(db);
            const lock = pgUniqueLock(db);
            for (const table of [
              stores.agentEventAudits,
              stores.accessLog,
              stores.joinAttempts,
              stores.idempotencyKeys,
              stores.searchLog,
              stores.boardViews,
            ]) {
              expect(await table.pruneOlderThan(new Date(0))).toBe(0);
            }
            expect(await stores.sessions.sweepExpired(new Date())).toBe(0);
            expect(await lock.acquire(own("prune-tx"), 60)).toEqual(expect.any(String));
          }),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error("deadlock: body stalled on max:1 pool")),
              3000,
            );
          }),
        ]);
        expect(ran).toBe(true);
      } finally {
        clearTimeout(timeout);
      }
    });
  });

  it("unique lock: one winner, expiry frees it, release frees it", async () => {
    const lock = pgUniqueLock(sql);
    const key = own("k");
    const wins = await Promise.all([1, 2, 3, 4].map(() => lock.acquire(key, 300)));
    expect(wins.filter(Boolean)).toHaveLength(1);
    await sql`update job_unique_locks set expires_at = now() - interval '1 second' where key = ${key}`;
    const replacement = await lock.acquire(key, 300);
    expect(replacement).toEqual(expect.any(String));
    await lock.release(key, replacement!);
    const next = await lock.acquire(key, 300);
    expect(next).toEqual(expect.any(String));
    await lock.release(key, next!);
  });

  async function elapsedInTx(tx: postgres.TransactionSql) {
    const [row] = await tx<{ elapsed: string }[]>`
      select (clock_timestamp() - transaction_timestamp())::text as elapsed`;
    return row!.elapsed;
  }

  async function leaseCoversTtlFromAcquire(
    tx: postgres.TransactionSql,
    key: string,
    ttlSeconds: number,
    elapsedBeforeAcquire: string,
  ) {
    const [row] = await tx<{ ok: boolean }[]>`
      select (expires_at - transaction_timestamp())
        >= (${elapsedBeforeAcquire}::interval + make_interval(secs => ${ttlSeconds})) as ok
      from job_unique_locks where key = ${key}`;
    return row!.ok;
  }

  it("new locks get their full TTL even in an old transaction", async () => {
    await sql.begin(async (tx) => {
      await tx`select pg_sleep(0.2)`;
      const elapsed = await elapsedInTx(tx);
      const key = own("fresh-ttl");
      expect(await pgUniqueLock(tx).acquire(key, 60)).toEqual(expect.any(String));
      expect(await leaseCoversTtlFromAcquire(tx, key, 60, elapsed)).toBe(true);
    });
  });

  it("takes over a lock that expired after the transaction began", async () => {
    const key = own("elapsed-ttl");
    await sql.begin(async (tx) => {
      await tx`select pg_sleep(0.2)`;
      const elapsed = await elapsedInTx(tx);
      await tx`insert into job_unique_locks (key, expires_at)
        values (${key}, transaction_timestamp() + ${elapsed}::interval / 2)`;
      expect(await pgUniqueLock(tx).acquire(key, 60)).toEqual(expect.any(String));
      expect(await leaseCoversTtlFromAcquire(tx, key, 60, elapsed)).toBe(true);
    });
  });

  registerJobsServerTimeoutsAcceptance();
});
