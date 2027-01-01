import { readFileSync } from "node:fs";
import { URL } from "node:url";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetAlertRateLimitForTests } from "../src/alerts";
import { recordAccess } from "../src/admin/store";
import gate from "../edge/leaderboard-gate-worker";
import { GATE_MAX_BODY_BYTES } from "../src/leaderboards/gate";
import { activityLog, boardViewLogs, memberDataAccessLogs } from "../src/db/admin-schema";
import { fetchKitGameReviewQueue } from "../src/admin/kit-game-reviews";
import { createMemorySessionStore } from "../src/sessions";
import { gameDeals, games } from "../src/db/catalog-schema";
import { memberReadDb, observeMemberReads } from "../src/db/member-reads";
import { and, eq, gte, lte, or, sql } from "drizzle-orm";
import {
  accountRetention,
  accountRetentionStart,
  gameReviewReports,
  gameReviews,
  memberAlertEmails,
  memberGameEditions,
  memberGameLists,
  memberSteamGames,
  memberSteamLinkRequests,
  memberSteamLinks,
  profiles,
  users,
} from "../src/db/schema";
import {
  loadMembersBoardData,
  queueMembersBoardView,
  recordQueuedMembersBoardView,
} from "../src/kit-members";
import { loadMemberRanking } from "../src/leaderboards/members";
import { readSparksRanking } from "../src/leaderboards/sparks";
import { memberReadResponse } from "../src/member-reads";
import { accountGameLists, MAX_ACCOUNT_GAME_LIST_ROWS } from "../src/games/account-lists";
import { copyGuestGames, guestGameKey } from "../src/games/guest-games";
import { alertDeliveryStore, type Fired } from "../src/games/alert-delivery";
import { alertEmailStore, alertEmailToken, openAlertEmailToken } from "../src/games/alert-email";
import { deliverPriceAlerts } from "../src/games/alert-send";
import { stopPriceAlerts } from "../src/games/alert-stop";
import type { GdaClient } from "../src/games/gda";
import { ownerGamesFor } from "../src/games/owner-games";
import { gameReviewStore, reviewSection } from "../src/games/reviews";
import { PRUNE_DELETE_BATCH_SIZE } from "../src/jobs/constants";
import { pruneModelTables } from "../src/jobs/cron";
import { type AddressExpiryDecisions, pgPruneStores } from "../src/jobs/postgres";
import { steamStore } from "../src/steam/store";
import { seedAlertEmails } from "./helpers/alert-emails";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";
import { cookieFor, env, MEMBER, MODERATOR, OUTSIDER, seed, SUBJECT } from "./helpers/member-data";
import {
  createMemberDataFixture,
  type MemberDataFixture,
  testDatabaseUrl,
} from "./helpers/member-data-db";
import { createWebV1Fixture } from "./helpers/web-v1-fixture";

it("binds email links to the action and rejects expired, edited or foreign tokens", async () => {
  const secret = "k".repeat(32);
  const id = crypto.randomUUID();
  const expires = new Date(Date.now() + 60_000);
  const confirm = await alertEmailToken(secret, id, expires);
  const stop = await alertEmailToken(secret, id);
  expect(await openAlertEmailToken(secret, "confirm", confirm)).toBe(id);
  expect(await openAlertEmailToken(secret, "confirm", confirm, +expires)).toBeNull();
  expect(await openAlertEmailToken(secret, "unsubscribe", stop)).toBe(id);
  expect(await openAlertEmailToken(secret, "unsubscribe", confirm)).toBeNull();
  expect(await openAlertEmailToken(secret, "confirm", stop)).toBeNull();
  expect(
    await openAlertEmailToken(secret, "confirm", confirm.replace(id, crypto.randomUUID())),
  ).toBeNull();
  expect(await openAlertEmailToken("j".repeat(32), "confirm", confirm)).toBeNull();
});

describe.skipIf(!process.env.DATABASE_URL)(
  "Kit member board through the boundary (real Postgres)",
  () => {
    let fixture: MemberDataFixture;
    beforeAll(async () => {
      fixture = await createMemberDataFixture(process.env.DATABASE_URL!);
    });
    beforeEach(async () => {
      await fixture.reset();
      await seed(fixture.db);
      __resetAlertRateLimitForTests();
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});
    });
    afterEach(() => {
      vi.restoreAllMocks();
      return fixture?.reset();
    });
    afterAll(() => fixture?.dispose());

    it("keeps Steam links unique and revokes pending proof and imports on withdrawal", async () => {
      const db = fixture.db;
      const store = steamStore(db);
      const linkFor = (memberId: string) =>
        db.query.memberSteamLinks.findFirst({ where: eq(memberSteamLinks.memberId, memberId) });
      const owner = MEMBER.userId;
      const other = SUBJECT.userId;
      const steamId = "76561197960265729";
      const lastPlayedAt = new Date("2026-11-29T19:00:00Z");
      const game = { appId: 440, playtimeMinutes: 50, playtime2wMinutes: 25, lastPlayedAt };
      await expect(
        db.insert(memberSteamLinks).values({ memberId: owner, steamId64: "not-an-id" }),
      ).rejects.toThrow();
      await db.insert(memberSteamLinkRequests).values({
        memberId: other,
        stateHash: "expired",
        expiresAt: new Date(0),
      });
      expect(await store.start(owner, "first")).toBe(true);
      expect(
        await db
          .select()
          .from(memberSteamLinkRequests)
          .where(eq(memberSteamLinkRequests.memberId, other)),
      ).toEqual([]);
      expect(await store.claim(owner, "first")).toBe(true);
      expect(await store.claim(owner, "first")).toBe(false);
      await store.unlink(owner);
      expect(await store.complete(owner, "first", steamId)).toBe(false);
      expect(await store.start(owner, "second")).toBe(true);
      expect(await store.start(owner, "latest")).toBe(true);
      expect(await store.claim(owner, "second")).toBe(false);
      expect(await store.claim(owner, "latest")).toBe(true);
      expect(await store.complete(owner, "latest", "not-an-id")).toBe(false);
      expect(await store.complete(owner, "latest", steamId)).toBe(false);
      expect(await store.start(owner, "latest")).toBe(true);
      expect(await store.claim(owner, "latest")).toBe(true);
      expect(await store.complete(owner, "latest", steamId)).toBe(true);
      expect(await store.start(owner, "replacement")).toBe(false);
      expect(await store.start(other, "separate")).toBe(true);
      expect(await store.claim(other, "separate")).toBe(true);
      expect(await store.complete(other, "separate", steamId)).toBe(false);
      expect(await linkFor(other)).toBeUndefined();
      expect(await linkFor(owner)).toMatchObject({ syncOptIn: false, lastSyncedAt: null });

      const first = crypto.randomUUID();
      const stale = crypto.randomUUID();
      const current = crypto.randomUUID();
      expect(await store.startSync(owner, first)).toBeNull();
      expect(await store.setConsent(owner, true)).toBe(true);
      expect(await store.startSync(owner, first)).toBe(steamId);
      expect(await store.startSync(owner, stale)).toBeNull();
      expect(await store.dueForSync(100)).toEqual([]);
      await db.update(users).set({ member: false }).where(eq(users.id, owner));
      expect(await store.finishSync(owner, first, [game])).toBe(false);
      await db.update(users).set({ member: true }).where(eq(users.id, owner));
      expect(await store.finishSync(owner, first, [game, game])).toBe(false);
      expect(await store.finishSync(owner, first, [{ ...game, playtimeMinutes: -1 }])).toBe(false);
      expect(await store.finishSync(owner, first, [game])).toBe(true);
      expect(await db.select().from(memberSteamGames)).toEqual([{ memberId: owner, ...game }]);
      expect((await linkFor(owner))?.profilePublic).toBe(true);
      expect(await store.setConsent(owner, false)).toBe(true);
      expect(await db.select().from(memberSteamGames)).toEqual([]);
      expect(await linkFor(owner)).toMatchObject({ syncOptIn: false, lastSyncedAt: null });
      await store.setConsent(owner, true);
      await store.backOff(600);
      expect(await store.claimSync(owner, stale, true)).toEqual({ kind: "rate-limited" });
      expect(await store.dueForSync(100)).toEqual([{ memberId: owner }]);
      await fixture.client`update steam_api_budget set blocked_until = null`;
      expect(await store.startSync(owner, stale)).toBe(steamId);
      await store.setConsent(owner, false);
      await store.setConsent(owner, true);
      expect(await store.startSync(owner, current)).toBe(steamId);
      expect(await store.finishSync(owner, stale, [game])).toBe(false);
      expect(await store.finishSync(owner, current, [game])).toBe(true);
      await db.delete(users).where(eq(users.id, owner));
      expect(await linkFor(owner)).toBeUndefined();
      expect(await db.select().from(memberSteamGames)).toEqual([]);
      expect(await store.start(other, "abandoned")).toBe(true);
      await db.delete(users).where(eq(users.id, other));
      expect(await db.select().from(memberSteamLinkRequests)).toEqual([]);
    });

    it("rolls back a Steam claim when the shared quota is full", async () => {
      const { db, client } = fixture;
      const owner = MEMBER.userId;
      const store = steamStore(db);
      await db.insert(memberSteamLinks).values({
        memberId: owner,
        steamId64: "76561197960265729",
        syncOptIn: true,
      });
      await client`insert into steam_api_budget (hour, calls)
        values (floor(extract(epoch from statement_timestamp()) / 3600)::integer, 3600)
        on conflict (id) do update set hour = excluded.hour, calls = excluded.calls`;
      expect(await store.startSync(owner, crypto.randomUUID())).toBeNull();
      expect(await store.claimSync(owner, crypto.randomUUID(), true)).toEqual({
        kind: "rate-limited",
      });
      expect(await store.dueForSync(100)).toEqual([{ memberId: owner }]);
      await client`delete from steam_api_budget`;
    });

    it("installs bot_v1 twice and exposes only consented live rows to a read-only reader", async () => {
      const { db, client, schemaName } = fixture;
      const contract = `${schemaName}_bot`;
      const reader = `${schemaName}_reader`;
      const apply = readFileSync(new URL("../sql/bot_v1.sql", import.meta.url), "utf8")
        .replaceAll(/\bpublic\b/g, schemaName)
        .replaceAll(/\bbot_v1\b/g, contract)
        .replace(`SELECT '${contract}'::text`, "SELECT 'bot_v1'::text")
        .replaceAll(/\btwo_bot_reader\b/g, reader);
      const readAsBot = (query: string) =>
        client.begin(async (tx) => {
          await tx`set local role ${tx(reader)}`;
          return tx.unsafe(query);
        });
      const links = () => readAsBot(`select * from ${contract}.member_steam_link`);
      const games = () => readAsBot(`select * from ${contract}.member_steam_games`);
      const meta = () => readAsBot(`select * from ${contract}.contract_meta`);
      const owner = MEMBER.userId;
      const other = SUBJECT.userId;
      const steamId = "76561197960265729";
      const playedAt = new Date("2026-11-29T19:00:00Z");
      await db.insert(memberSteamLinks).values([
        {
          memberId: owner,
          steamId64: steamId,
          syncOptIn: true,
          profilePublic: true,
          lastSyncedAt: playedAt,
        },
        { memberId: other, steamId64: "76561197960265730", syncOptIn: false },
      ]);
      await db.insert(memberSteamGames).values({
        memberId: owner,
        appId: 4_294_967_295,
        playtimeMinutes: 90,
        playtime2wMinutes: 8,
        lastPlayedAt: playedAt,
      });

      try {
        await client.unsafe(apply);
        const [barriers] = await client`select count(*)::int as count from pg_class
          where relnamespace = ${contract}::regnamespace and relkind = 'v'
            and reloptions @> array['security_barrier=true']`;
        expect(barriers?.count).toBe(2);
        const installed = await meta();
        expect(installed).toEqual([{ version: "bot_v1", applied_at: expect.any(String) }]);
        expect(await links()).toEqual([]);
        expect(await games()).toEqual([]);
        await client`update ${client(contract)}._contract_state set steam_linking_enabled = true`;
        await client.unsafe(apply);
        expect(await meta()).toEqual(installed);
        expect(await links()).toEqual([
          {
            discord_user_id: owner,
            steam_id64: steamId,
            linked_at: expect.any(String),
            profile_public: true,
            last_synced_at: "2026-11-29 19:00:00+00",
          },
        ]);
        expect(await games()).toEqual([
          {
            discord_user_id: owner,
            app_id: "4294967295",
            playtime_forever_min: 90,
            playtime_2w_min: 8,
            last_played_at: "2026-11-29 19:00:00+00",
          },
        ]);
        for (const query of [
          `select * from ${schemaName}.users`,
          `select * from ${schemaName}.member_steam_links`,
          `select * from ${schemaName}.member_steam_games`,
          `select * from ${contract}._contract_state`,
          `update ${contract}.contract_meta set applied_at = now()`,
          `create table ${contract}.refused (id int)`,
        ])
          await expect(readAsBot(query)).rejects.toMatchObject({ code: "42501" });

        await db
          .insert(profiles)
          .values({ userId: owner, communityGameSnapshotsOptOut: true })
          .onConflictDoUpdate({
            target: profiles.userId,
            set: { communityGameSnapshotsOptOut: true },
          });
        expect(await links()).toEqual([]);
        expect(await games()).toEqual([]);
        await db
          .update(profiles)
          .set({ communityGameSnapshotsOptOut: false })
          .where(eq(profiles.userId, owner));
        expect(await games()).toHaveLength(1);
        await db.delete(users).where(eq(users.id, owner));
        expect(await links()).toEqual([]);
        expect(await games()).toEqual([]);
      } finally {
        await client`drop schema if exists ${client(contract)} cascade`;
        await client`drop role if exists ${client(reader)}`;
      }
    });

    it("serves 200, writes one audit row and one anonymous board-view row", async () => {
      const connection = observeMemberReads(fixture.db);
      const locals: Record<string, unknown> = {};
      const res = await memberReadResponse(
        { method: "GET", route: "/leaderboards/members" },
        {
          resource: "leaderboard",
          action: "list",
          route: "leaderboards.members",
          viewer: MEMBER.userId,
        },
        (entry) => recordAccess(fixture.db, entry),
        async () => {
          const data = await loadMembersBoardData({
            env: { APP_URL: "https://next.example.test" } as never,
            session: { status: "authenticated", userId: MEMBER.userId, member: true },
            seasonParam: null,
            scopeParam: null,
            activityParam: null,
            setHeaders: () => {},
            dbForFn: async () => connection,
            loadRankingFn: (db, ...board) => loadMemberRanking(db, [], ...board),
            queueBoardViewFn: (db, entry) => queueMembersBoardView(locals, db, entry),
          });
          return new Response(data.rows.map((row) => row.username).join(" "), { status: 200 });
        },
        (response) => recordQueuedMembersBoardView(locals, response.status),
      );
      expect(res.status).toBe(200);
      expect(await res.text()).toContain(SUBJECT.username);
      const views = await fixture.db.select().from(boardViewLogs);
      expect(views).toMatchObject([
        { normalizedBoardKey: "members", scope: "overall", season: "all", resultCount: 1 },
      ]);
      const audits = await fixture.db.select().from(memberDataAccessLogs);
      expect(audits).toMatchObject([
        {
          viewerDiscordId: MEMBER.userId,
          resource: "leaderboard",
          action: "list",
          route: "leaderboards.members",
          subjectUserIds: [SUBJECT.userId],
        },
      ]);
    });

    it("withholds the events board when Discord hides cannot be read", async () => {
      const board = await loadMembersBoardData({
        env: { APP_URL: "https://next.example.test" } as never,
        session: { status: "authenticated", userId: MEMBER.userId, member: true },
        seasonParam: null,
        scopeParam: null,
        activityParam: null,
        setHeaders: () => {},
        dbForFn: async () => fixture.db,
      });
      expect(board).toMatchObject({ available: false, rows: [] });
    });

    it("hides a member the bot hides from event rows, ranks and counts for both scopes", async () => {
      const bot = await createWebV1Fixture(process.env.DATABASE_URL!);
      const GUILD = "100000000000000001";
      try {
        await bot.sql`create table web_v1.leaderboard_visibility (guild_id text, support_hides_confirmed boolean)`;
        await bot.sql`create table web_v1.leaderboard_hide_revision (hides_revision bigint)`;
        await bot.sql`insert into web_v1.leaderboard_hide_revision values (1)`;
        await bot.sql`create table web_v1.leaderboard_hidden_members (member_id text)`;
        await fixture.client`
          insert into rsvps (event_id, user_id, status)
          select event_id, ${MODERATOR.userId}, status from rsvps
          where user_id = ${SUBJECT.userId} limit 1`;
        const web = observeMemberReads(fixture.db);
        const env = {
          APP_URL: "https://next.example.test",
          DISCORD_GUILD_ID: GUILD,
          BOT_READS: bot.readDb(),
        } as never;
        const board = async (scopeParam: string | null, viewer = MODERATOR.userId) => {
          let vouched: string | undefined;
          const response = await memberReadResponse(
            { method: "GET", route: "/leaderboards/members" },
            {
              resource: "leaderboard",
              action: "list",
              route: "leaderboards.members",
              viewer,
            },
            (entry) => recordAccess(fixture.db, entry),
            async () =>
              Response.json(
                await loadMembersBoardData({
                  env,
                  session: { status: "authenticated", userId: viewer, member: true },
                  seasonParam: null,
                  scopeParam,
                  activityParam: null,
                  setHeaders: (headers) => void (vouched = headers["x-leaderboard-hides"]),
                  dbForFn: async () => web,
                }),
              ),
          );
          // The edge gate passes a board only with this, so it must never vouch for an unknown list.
          expect(vouched).toBe(
            response.status === 200 ? "website+discord+analytics+support" : undefined,
          );
          return { status: response.status, body: await response.text() };
        };
        const rows = async (scope: string | null, viewer = MODERATOR.userId) =>
          JSON.parse((await board(scope, viewer)).body).rows.map(
            (row: { rank: number; username: string; count: number }) => [
              row.rank,
              row.username,
              row.count,
            ],
          );

        expect((await board(null)).status).toBe(503);
        await bot.sql`insert into web_v1.leaderboard_visibility values ('999999999999999999', true)`;
        expect((await board(null)).status).toBe(503);
        // Nobody is on the support list, and staff have not said that is complete.
        await bot.sql`update web_v1.leaderboard_visibility set guild_id = ${GUILD}, support_hides_confirmed = false`;
        expect((await board(null)).status).toBe(503);
        await bot.sql`update web_v1.leaderboard_visibility set support_hides_confirmed = true`;
        const both = [
          [1, SUBJECT.username, 1],
          [2, MODERATOR.username, 1],
        ];
        expect(await rows(null)).toEqual(both);
        expect(await rows("relative")).toEqual(both);

        await bot.sql`insert into web_v1.leaderboard_hidden_members values (${SUBJECT.userId})`;
        for (const scope of [null, "relative"]) {
          expect(await rows(scope)).toEqual([[1, MODERATOR.username, 1]]);
          expect((await board(scope)).body).not.toContain(SUBJECT.userId);
        }
        expect(await rows("relative", SUBJECT.userId)).toEqual([]);
        expect((await board("relative", SUBJECT.userId)).body).not.toContain(SUBJECT.userId);

        // Overlapping bot hide and website opt-out: clearing either alone keeps the member hidden.
        await fixture.db
          .update(profiles)
          .set({ leaderboardOptOut: true })
          .where(eq(profiles.userId, SUBJECT.userId));
        for (const scope of [null, "relative"]) {
          expect(await rows(scope)).toEqual([[1, MODERATOR.username, 1]]);
          expect((await board(scope)).body).not.toContain(SUBJECT.userId);
        }
        expect(await rows("relative", SUBJECT.userId)).toEqual([]);
        expect((await board("relative", SUBJECT.userId)).body).not.toContain(SUBJECT.userId);

        await bot.sql`delete from web_v1.leaderboard_hidden_members where member_id = ${SUBJECT.userId}`;
        for (const scope of [null, "relative"]) {
          expect(await rows(scope)).toEqual([[1, MODERATOR.username, 1]]);
          expect((await board(scope)).body).not.toContain(SUBJECT.userId);
        }
        expect(await rows("relative", SUBJECT.userId)).toEqual([]);
        expect((await board("relative", SUBJECT.userId)).body).not.toContain(SUBJECT.userId);

        await fixture.db
          .update(profiles)
          .set({ leaderboardOptOut: false })
          .where(eq(profiles.userId, SUBJECT.userId));
        expect(await rows(null)).toEqual(both);
        expect(await rows("relative", SUBJECT.userId)).toEqual(both);
      } finally {
        await bot.dispose();
      }
    });

    it("keeps an older board in front of visitors only until the bot's 0511 commits", async () => {
      const name = `leaderboard_gate_${crypto.randomUUID().replaceAll("-", "")}`;
      const url = testDatabaseUrl(process.env.DATABASE_URL!);
      await fixture.client.unsafe(`create database ${name}`);
      url.pathname = `/${name}`;
      const bot = postgres(url.href, { max: 1, onnotice: () => {} });
      const ask = async (guild = "1") => {
        const response = await gate.fetch(
          new Request("https://togetherweown.com/leaderboards/members"),
          {
            ORIGIN: { fetch: async () => new Response("board", { headers: { age: "1" } }) },
            BOT_DB: { connectionString: url.href },
            DISCORD_GUILD_ID: guild,
          } as never,
        );
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        return [response.status, response.headers.get("x-leaderboard-gate")];
      };
      const waiting = [200, "waiting"];
      const withheld = [503, "withheld"];
      try {
        expect(await ask()).toEqual(withheld);
        await bot.unsafe(`
          create schema web_v1;
          create table web_v1.contract_meta (guild_id text);
          insert into web_v1.contract_meta values ('1');
          create table member_leaderboard_opt_outs (member_id text)`);
        expect(await ask()).toEqual(waiting);
        expect(await ask("2")).toEqual(withheld);
        await bot.unsafe(`
          begin;
          alter table member_leaderboard_opt_outs rename to leaderboard_hides;
          create view member_leaderboard_opt_outs as table leaderboard_hides`);
        expect(await ask()).toEqual(waiting);
        await bot.unsafe("commit");
        expect(await ask()).toEqual(withheld);
        await bot.unsafe("drop view member_leaderboard_opt_outs");
        expect(await ask()).toEqual(withheld);
      } finally {
        await bot.end({ timeout: 1 });
        await fixture.client.unsafe(`drop database ${name} with (force)`);
      }
    });

    it("passes an older board's exact bytes only once read whole, and withholds one too large or broken to read", async () => {
      const name = `leaderboard_gate_${crypto.randomUUID().replaceAll("-", "")}`;
      const url = testDatabaseUrl(process.env.DATABASE_URL!);
      await fixture.client.unsafe(`create database ${name}`);
      url.pathname = `/${name}`;
      const bot = postgres(url.href, { max: 1, onnotice: () => {} });
      const cookie = "session=renewed; Path=/; HttpOnly";
      const stream = (chunks: Uint8Array[], last?: () => Promise<void>, fail = false) =>
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            const chunk = chunks.shift();
            if (chunk) return controller.enqueue(chunk);
            await last?.();
            if (fail) controller.error(new Error("origin reset"));
            else controller.close();
          },
        });
      const ask = async (body: ReadableStream<Uint8Array>) => {
        const response = await gate.fetch(
          new Request("https://togetherweown.com/leaderboards/members"),
          {
            ORIGIN: {
              fetch: async () => new Response(body, { headers: { "set-cookie": cookie } }),
            },
            BOT_DB: { connectionString: url.href },
            DISCORD_GUILD_ID: "1",
          } as never,
        );
        return {
          gate: response.headers.get("x-leaderboard-gate"),
          cookie: response.headers.get("set-cookie"),
          bytes: new Uint8Array(await response.arrayBuffer()),
        };
      };
      const board = [new Uint8Array([0xef, 0xbb, 0xbf, 0x3c]), new Uint8Array([0xff, 0x00, 0x80])];
      try {
        await bot.unsafe(`
          create schema web_v1;
          create table web_v1.contract_meta (guild_id text);
          insert into web_v1.contract_meta values ('1');
          create table member_leaderboard_opt_outs (member_id text)`);
        const exact = await ask(stream(board.map((chunk) => chunk.slice())));
        expect(exact).toMatchObject({ gate: "waiting", cookie });
        expect([...exact.bytes]).toEqual([0xef, 0xbb, 0xbf, 0x3c, 0xff, 0x00, 0x80]);
        const atLimit = await ask(stream([new Uint8Array(GATE_MAX_BODY_BYTES)]));
        expect([atLimit.gate, atLimit.bytes.byteLength]).toEqual(["waiting", GATE_MAX_BODY_BYTES]);
        for (const body of [
          stream([new Uint8Array(GATE_MAX_BODY_BYTES), new Uint8Array(1)]),
          stream(
            board.map((chunk) => chunk.slice()),
            undefined,
            true,
          ),
        ]) {
          expect(await ask(body)).toMatchObject({ gate: "withheld", cookie });
        }
        // 0511 commits while the last bytes are on their way: the check comes after them.
        await bot.unsafe(`
          begin;
          alter table member_leaderboard_opt_outs rename to leaderboard_hides;
          create view member_leaderboard_opt_outs as table leaderboard_hides`);
        const late = await ask(
          stream(
            board.map((chunk) => chunk.slice()),
            async () => void (await bot.unsafe("commit")),
          ),
        );
        expect(late).toMatchObject({ gate: "withheld", cookie });
      } finally {
        await bot.end({ timeout: 1 });
        await fixture.client.unsafe(`drop database ${name} with (force)`);
      }
    });

    it("ranks all-time Sparks after website opt-outs and membership checks without serializing IDs", async () => {
      const bot = await createWebV1Fixture(process.env.DATABASE_URL!);
      const GUILD = "100000000000000001";
      const erased = "100000000000000109";
      try {
        await bot.sql`
          create table web_v1.voice_seeding_leaderboard (
            season_id text, member_id text, rooms_sparked bigint
          )
        `;
        await bot.sql`create table web_v1.leaderboard_hidden_members (member_id text)`;
        await bot.sql`create table web_v1.leaderboard_visibility (guild_id text, support_hides_confirmed boolean)`;
        await bot.sql`create table web_v1.leaderboard_hide_revision (hides_revision bigint)`;
        await bot.sql`insert into web_v1.leaderboard_hide_revision values (1)`;
        await bot.sql`insert into web_v1.leaderboard_visibility values (${GUILD}, false)`;
        await bot.sql`
          insert into web_v1.voice_seeding_leaderboard values
            ('all', ${MEMBER.userId}, 5), ('all', ${SUBJECT.userId}, 5),
            ('all', ${MODERATOR.userId}, 20), ('all', ${OUTSIDER.userId}, 15),
            ('all', ${erased}, 12), ('2026-Q4', ${MEMBER.userId}, 999)
        `;
        await fixture.db
          .insert(profiles)
          .values({ userId: MODERATOR.userId, leaderboardOptOut: true });
        const web = observeMemberReads(fixture.db);
        const board = observeMemberReads(bot.readDb() as unknown as typeof web);
        await expect(readSparksRanking(web, board, GUILD)).rejects.toThrow(
          "Leaderboard hides are unknown",
        );
        await bot.sql`update web_v1.leaderboard_visibility set support_hides_confirmed = true`;
        const response = await memberReadResponse(
          { method: "GET", route: "/leaderboards/members" },
          {
            resource: "leaderboard",
            action: "list",
            route: "leaderboards.members",
            viewer: MEMBER.userId,
          },
          (entry) => recordAccess(fixture.db, entry),
          async () =>
            Response.json(
              await loadMembersBoardData({
                env: { APP_URL: "https://next.example.test" } as never,
                session: { status: "authenticated", userId: MEMBER.userId, member: true },
                boardParam: "sparks",
                seasonParam: null,
                scopeParam: null,
                activityParam: null,
                setHeaders: () => {},
                dbForFn: async () => web,
                loadSparksRankingFn: () => readSparksRanking(web, board, GUILD),
              }),
            ),
        );
        expect(response.status).toBe(200);
        const body = await response.text();
        expect(body).not.toMatch(/10000000000000010[1-49]|userId/);
        expect(JSON.parse(body)).toMatchObject({
          sparks: true,
          rows: [
            { rank: 1, username: SUBJECT.username, count: 5, isViewer: false },
            { rank: 2, username: MEMBER.username, count: 5, isViewer: true },
          ],
        });
        expect(await fixture.db.select().from(memberDataAccessLogs)).toMatchObject([
          { subjectUserIds: [SUBJECT.userId, MODERATOR.userId, OUTSIDER.userId, erased] },
        ]);
      } finally {
        await bot.dispose();
      }
    });

    it("retries or withholds on overlapping and repeated hide switches across Events and Sparks", async () => {
      const bot = await createWebV1Fixture(process.env.DATABASE_URL!);
      const GUILD = "100000000000000001";
      try {
        await bot.sql`create table web_v1.leaderboard_visibility (guild_id text, support_hides_confirmed boolean)`;
        await bot.sql`create table web_v1.leaderboard_hide_revision (hides_revision bigint)`;
        await bot.sql`create table web_v1.leaderboard_hidden_members (member_id text)`;
        await bot.sql`
          create table web_v1.voice_seeding_leaderboard (
            season_id text, member_id text, rooms_sparked bigint
          )
        `;
        await bot.sql`insert into web_v1.leaderboard_visibility values (${GUILD}, true)`;
        await bot.sql`insert into web_v1.leaderboard_hide_revision values (1)`;
        await bot.sql`
          insert into web_v1.voice_seeding_leaderboard values
            ('all', ${SUBJECT.userId}, 10),
            ('all', ${MODERATOR.userId}, 5)
        `;
        await fixture.client`
          insert into rsvps (event_id, user_id, status)
          select event_id, ${MODERATOR.userId}, status from rsvps
          where user_id = ${SUBJECT.userId} limit 1`;

        const rawUnsafe = bot.sql.unsafe.bind(bot.sql);
        let onAfterHideRead: (() => Promise<void>) | undefined;
        let onAfterSparksCandidates: (() => Promise<void>) | undefined;
        let inHook = false;
        bot.sql.unsafe = (async (...args: Parameters<typeof rawUnsafe>) => {
          const res = await rawUnsafe(...args);
          if (!inHook) {
            const text = String(args[0] ?? "");
            if (text.includes("leaderboard_hidden_members") && onAfterHideRead) {
              const hook = onAfterHideRead;
              onAfterHideRead = undefined;
              inHook = true;
              try {
                await hook();
              } finally {
                inHook = false;
              }
            } else if (text.includes("voice_seeding_leaderboard") && onAfterSparksCandidates) {
              const hook = onAfterSparksCandidates;
              onAfterSparksCandidates = undefined;
              inHook = true;
              try {
                await hook();
              } finally {
                inHook = false;
              }
            }
          }
          return res;
        }) as typeof bot.sql.unsafe;
        const hookingBot = bot.readDb();
        const web = observeMemberReads(fixture.db);
        const env = {
          APP_URL: "https://next.example.test",
          DISCORD_GUILD_ID: GUILD,
          BOT_READS: hookingBot,
        } as never;
        const callBoard = async (opts: {
          scope?: string | null;
          board?: string | null;
          viewer?: string;
        }) => {
          let vouched: string | undefined;
          let cacheControl: string | undefined;
          const response = await memberReadResponse(
            { method: "GET", route: "/leaderboards/members" },
            {
              resource: "leaderboard",
              action: "list",
              route: "leaderboards.members",
              viewer: opts.viewer ?? MODERATOR.userId,
            },
            (entry) => recordAccess(fixture.db, entry),
            async () =>
              Response.json(
                await loadMembersBoardData({
                  env,
                  session: {
                    status: "authenticated",
                    userId: opts.viewer ?? MODERATOR.userId,
                    member: true,
                  },
                  boardParam: opts.board ?? null,
                  seasonParam: null,
                  scopeParam: opts.scope ?? null,
                  activityParam: null,
                  setHeaders: (headers) => {
                    vouched = headers["x-leaderboard-hides"];
                    cacheControl = headers["cache-control"];
                  },
                  dbForFn: async () => web,
                  loadSparksRankingFn:
                    opts.board === "sparks"
                      ? () =>
                          readSparksRanking(
                            web,
                            memberReadDb(hookingBot as unknown as typeof web),
                            GUILD,
                          )
                      : undefined,
                }),
              ),
          );
          if (response.status !== 200) {
            expect(vouched).toBeUndefined();
          } else {
            expect(vouched).toBe("website+discord+analytics+support");
          }
          return { status: response.status, cacheControl, body: await response.text() };
        };

        // Fail closed when hides_revision is missing or null.
        await bot.sql`update web_v1.leaderboard_hide_revision set hides_revision = null`;
        expect((await callBoard({})).status).toBe(503);
        await bot.sql`delete from web_v1.leaderboard_hide_revision`;
        expect((await callBoard({})).status).toBe(503);
        await bot.sql`insert into web_v1.leaderboard_hide_revision values (10)`;

        // 1. Web -> Discord switch during pause after bot hide read (Events overall, relative, hidden viewer, Sparks).
        for (const scenario of [
          { scope: null, board: null, viewer: MODERATOR.userId, expectMod: true },
          { scope: "relative", board: null, viewer: MODERATOR.userId, expectMod: true },
          { scope: "relative", board: null, viewer: SUBJECT.userId, expectMod: false },
          { scope: null, board: "sparks", viewer: MODERATOR.userId, expectMod: true },
        ]) {
          await bot.sql`delete from web_v1.leaderboard_hidden_members`;
          await fixture.db
            .insert(profiles)
            .values({ userId: SUBJECT.userId, leaderboardOptOut: true })
            .onConflictDoUpdate({ target: profiles.userId, set: { leaderboardOptOut: true } });
          let rev = 20;
          await bot.sql`update web_v1.leaderboard_hide_revision set hides_revision = ${rev}`;
          onAfterHideRead = async () => {
            // Set Discord hide + bump revision, then clear Web hide before Web SQL runs.
            rev += 1;
            await bot.sql`insert into web_v1.leaderboard_hidden_members values (${SUBJECT.userId})`;
            await bot.sql`update web_v1.leaderboard_hide_revision set hides_revision = ${rev}`;
            await fixture.db
              .update(profiles)
              .set({ leaderboardOptOut: false })
              .where(eq(profiles.userId, SUBJECT.userId));
          };
          const res = await callBoard(scenario);
          expect(res.status).toBe(200);
          expect(res.body).not.toContain(SUBJECT.username);
          const names = JSON.parse(res.body).rows.map((r: { username: string }) => r.username);
          expect(names).toEqual(scenario.expectMod ? [MODERATOR.username] : []);
        }

        // 2. Sparks pause after candidates read (Discord -> Web switch).
        await bot.sql`insert into web_v1.leaderboard_hidden_members values (${SUBJECT.userId}) on conflict do nothing`;
        await bot.sql`delete from web_v1.leaderboard_hidden_members`;
        await bot.sql`insert into web_v1.leaderboard_hidden_members values (${SUBJECT.userId})`;
        await fixture.db
          .update(profiles)
          .set({ leaderboardOptOut: false })
          .where(eq(profiles.userId, SUBJECT.userId));
        onAfterSparksCandidates = async () => {
          await fixture.db
            .update(profiles)
            .set({ leaderboardOptOut: true })
            .where(eq(profiles.userId, SUBJECT.userId));
          await bot.sql`delete from web_v1.leaderboard_hidden_members`;
          await bot.sql`update web_v1.leaderboard_hide_revision set hides_revision = 99`;
        };
        const sparksReverse = await callBoard({ board: "sparks" });
        expect(sparksReverse.status).toBe(200);
        expect(
          JSON.parse(sparksReverse.body).rows.map((r: { username: string }) => r.username),
        ).toEqual([MODERATOR.username]);

        // 3. Repeated switches (Web -> Discord -> Web) during consecutive attempts.
        await bot.sql`delete from web_v1.leaderboard_hidden_members`;
        await fixture.db
          .update(profiles)
          .set({ leaderboardOptOut: true })
          .where(eq(profiles.userId, SUBJECT.userId));
        let revSeq = 100;
        await bot.sql`update web_v1.leaderboard_hide_revision set hides_revision = ${revSeq}`;
        let switches = 0;
        const switchOnce = async () => {
          switches += 1;
          revSeq += 1;
          if (switches === 1) {
            await bot.sql`insert into web_v1.leaderboard_hidden_members values (${SUBJECT.userId})`;
            await bot.sql`update web_v1.leaderboard_hide_revision set hides_revision = ${revSeq}`;
            await fixture.db
              .update(profiles)
              .set({ leaderboardOptOut: false })
              .where(eq(profiles.userId, SUBJECT.userId));
            onAfterHideRead = switchOnce;
          } else if (switches === 2) {
            await fixture.db
              .update(profiles)
              .set({ leaderboardOptOut: true })
              .where(eq(profiles.userId, SUBJECT.userId));
            await bot.sql`delete from web_v1.leaderboard_hidden_members`;
            await bot.sql`update web_v1.leaderboard_hide_revision set hides_revision = ${revSeq}`;
          }
        };
        onAfterHideRead = switchOnce;
        const repeated = await callBoard({});
        expect(repeated.status).toBe(200);
        expect(switches).toBe(2);
        expect(JSON.parse(repeated.body).rows.map((r: { username: string }) => r.username)).toEqual(
          [MODERATOR.username],
        );

        // 4. Continuous thrashing (>3 switches) fails closed with 503 and no proof header.
        const thrash = async () => {
          revSeq += 1;
          await bot.sql`update web_v1.leaderboard_hide_revision set hides_revision = ${revSeq}`;
          onAfterHideRead = thrash;
        };
        onAfterHideRead = thrash;
        const thrashed = await callBoard({});
        expect(thrashed.status).toBe(503);
        expect(thrashed.body).not.toContain(SUBJECT.username);
        onAfterHideRead = undefined;
        await bot.sql`delete from web_v1.leaderboard_hidden_members`;
        await bot.sql`update web_v1.leaderboard_hide_revision set hides_revision = ${revSeq}`;
        onAfterSparksCandidates = thrash;
        const sparksThrashed = await callBoard({ board: "sparks" });
        expect(sparksThrashed.status).toBe(503);
        onAfterSparksCandidates = undefined;
      } finally {
        await bot.dispose();
      }
    });
    describe("account game lists", () => {
      const fetchedAt = new Date("2026-12-01T00:00:00Z");
      const staleAt = new Date("2026-12-08T00:00:00Z");
      const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
      const checkedAt = minutesAgo(120);
      const published = (igdbId: number, slug: string, steamAppId?: number) => ({
        igdbId,
        slug,
        allowlisted: true,
        name: slug.toUpperCase(),
        fetchedAt,
        staleAt,
        steamAppId,
      });
      const entry = (igdbId: number, slug: string) => ({ igdbId, slug, name: slug.toUpperCase() });
      const confirmFixtureEmail = async (memberId: string) => {
        const store = alertEmailStore(fixture.db);
        const pending = await store.request(memberId, `${memberId}@example.test`);
        expect(await store.confirm(pending!.id)).toBe(true);
      };
      beforeEach(async () => {
        await fixture.db
          .insert(games)
          .values([
            published(1, "alpha", 440),
            published(2, "beta"),
            { igdbId: 3, slug: "hidden", allowlisted: false },
            { igdbId: 4, slug: "unfetched", allowlisted: true },
            { ...published(5, "delisted"), allowlisted: false },
          ]);
      });
      afterEach(() =>
        fixture.db.delete(games).where(or(lte(games.igdbId, 5), gte(games.igdbId, 900_000))),
      );

      it("keeps one list per game, refuses unpublished games, purges hidden ones, isolates accounts", async () => {
        const store = accountGameLists(fixture.db);
        const me = MEMBER.userId;
        expect(await store.set(me, 1, "wishlist")).toBe(true);
        expect(await store.set(me, 2, "ignored")).toBe(true);
        expect(await store.set(me, 3, "wishlist")).toBe(false);
        expect(await store.set(me, 99, "wishlist")).toBe(false);
        expect(await store.set(me, 0, "wishlist")).toBe(false);
        expect(await store.set(me, 1, "owned" as never)).toBe(false);
        expect(await store.find("alpha")).toBe(1);
        for (const [id, slug] of [
          [4, "unfetched"],
          [5, "delisted"],
        ] as const) {
          expect(await store.set(me, id, "wishlist")).toBe(false);
          expect(await store.find(slug)).toBeNull();
        }
        expect(await store.read(me)).toEqual({
          wishlist: [entry(1, "alpha")],
          ignored: [entry(2, "beta")],
          owned: { complete: true, games: [] },
          hidden: [],
          alerts: {},
          unpriced: [],
        });
        expect(await store.set(me, 2, "wishlist")).toBe(true);
        expect((await store.read(me)).unpriced).toEqual(["beta"]);
        expect(await store.set(me, 2, "ignored")).toBe(true);
        expect(await store.set(me, 1, "ignored")).toBe(true);
        expect((await store.read(me)).ignored.map((g) => g.igdbId).sort()).toEqual([1, 2]);
        await store.remove(me, "beta");
        expect(await store.read(me)).toEqual({
          wishlist: [],
          ignored: [entry(1, "alpha")],
          owned: { complete: true, games: [] },
          hidden: [],
          alerts: {},
          unpriced: [],
        });
        expect(await store.read(SUBJECT.userId)).toEqual({
          wishlist: [],
          ignored: [],
          owned: { complete: true, games: [] },
          hidden: [],
          alerts: {},
          unpriced: [],
        });
        await fixture.db.update(games).set({ allowlisted: false }).where(eq(games.igdbId, 1));
        const mine = async () =>
          (await fixture.db.select().from(memberGameLists)).filter((r) => r.memberId === me);
        expect(await store.set(me, 5, "wishlist")).toBe(false);
        expect((await mine()).map((r) => r.igdbId)).toEqual([1]);
        expect(await store.set(me, 2, "wishlist")).toBe(true);
        expect((await mine()).map((r) => r.igdbId)).toEqual([2]);
      });

      it("syncs each saved edition only for its owner and removes just that offer", async () => {
        const owner = MEMBER.userId;
        const desktop = accountGameLists(fixture.db);
        const phone = accountGameLists(memberReadDb(fixture.db));
        const standard = {
          store: "steam",
          productId: "41",
          region: "us",
          edition: "Standard",
          platform: "PC",
          state: "missing",
          price: null,
          checkedAt: null,
        } as const;
        const deluxe = { ...standard, productId: "42", edition: "Deluxe" };
        expect(await desktop.saveEdition(owner, 5, deluxe)).toBe(false);
        expect(await desktop.saveEdition(owner, 1, standard)).toBe(true);
        expect(await desktop.saveEdition(owner, 1, deluxe)).toBe(true);
        expect(await desktop.saveEdition(owner, 1, deluxe)).toBe(true);
        expect(await phone.readEditions(SUBJECT.userId)).toEqual([]);
        await desktop.removeEdition(SUBJECT.userId, "alpha", deluxe);
        expect(await phone.readEditions(owner)).toMatchObject([
          { slug: "alpha", productId: "42", edition: "Deluxe" },
          { slug: "alpha", productId: "41", edition: "Standard" },
        ]);
        await desktop.removeEdition(owner, "alpha", deluxe);
        expect(await phone.readEditions(owner)).toMatchObject([{ productId: "41" }]);
        expect((await phone.read(owner)).wishlist).toEqual([]);
        await fixture.db.delete(users).where(eq(users.id, owner));
        expect(await phone.readEditions(owner)).toEqual([]);
      });

      it("keeps price alerts on the owner's published wishlist entries only", async () => {
        const store = accountGameLists(fixture.db);
        const me = MEMBER.userId;
        const alert = { belowCents: 999, email: true, discord: false };
        await confirmFixtureEmail(me);
        await store.set(me, 1, "wishlist");
        await store.set(me, 2, "ignored");
        await store.set(SUBJECT.userId, 1, "wishlist");
        expect(await store.setAlert(me, "alpha", alert)).toBe(true);
        expect(await store.setAlert(me, "beta", alert)).toBe(false);
        expect(await store.setAlert(me, "missing", alert)).toBe(false);
        expect(await store.setAlert(me, "alpha", { ...alert, email: false })).toBe(false);
        expect(await store.setAlert(me, "alpha", { ...alert, belowCents: 100_001 })).toBe(false);
        await store.set(me, 2, "wishlist");
        expect(await store.setAlert(me, "beta", alert)).toBe(false);
        expect(await store.setAlert(me, "beta", null)).toBe(true);
        await store.set(me, 2, "ignored");
        expect((await store.read(me)).alerts).toEqual({ alpha: alert });
        expect((await store.read(SUBJECT.userId)).alerts).toEqual({});
        await store.set(me, 1, "wishlist");
        expect((await store.read(me)).alerts).toEqual({ alpha: alert });
        await store.set(me, 1, "ignored");
        await store.set(me, 1, "wishlist");
        expect((await store.read(me)).alerts).toEqual({});
        expect(await store.setAlert(me, "alpha", alert)).toBe(true);
        expect(await store.setAlert(me, "alpha", null)).toBe(true);
        const [row] = await fixture.db
          .select()
          .from(memberGameLists)
          .where(and(eq(memberGameLists.memberId, me), eq(memberGameLists.igdbId, 1)));
        expect(row).toMatchObject({
          list: "wishlist",
          alertBelowCents: null,
          alertEmail: false,
          alertDiscord: false,
        });
        expect(await store.setAlert(me, "alpha", alert)).toBe(true);
        const alpha = and(eq(memberGameLists.memberId, me), eq(memberGameLists.igdbId, 1));
        for (const list of ["ignored", "wishlist"] as const)
          await fixture.db.update(memberGameLists).set({ list, addedAt: sql`now()` }).where(alpha);
        expect((await store.read(me)).alerts).toEqual({});
        await expect(
          fixture.db.update(memberGameLists).set({ alertEmail: false }).where(alpha),
        ).rejects.toThrow();
        await fixture.db.update(memberGameLists).set({ list: "ignored" }).where(alpha);
        expect(await store.setAlert(me, "alpha", null)).toBe(true);
        const [ignored] = await fixture.db.select().from(memberGameLists).where(alpha);
        expect(ignored).toMatchObject({ list: "ignored", alertBelowCents: null, alertSetAt: null });
        await store.set(me, 1, "wishlist");
        await fixture.db.update(games).set({ allowlisted: false }).where(eq(games.igdbId, 2));
        expect(await store.setAlert(me, "missing", alert)).toBe(false);
        expect((await store.read(me)).hidden).toEqual([entry(2, "beta")]);
        expect(await store.setAlert(me, "alpha", alert)).toBe(true);
        await fixture.db.update(games).set({ allowlisted: false }).where(eq(games.igdbId, 1));
        expect(await store.setAlert(me, "alpha", null)).toBe(true);
        expect((await store.read(me)).hidden).toEqual([]);
      });

      it("delivers each current member's matched Discord alerts once, without blocking member writes", async () => {
        const lists = accountGameLists(fixture.db);
        const delivery = alertDeliveryStore(fixture.db);
        const me = MEMBER.userId;
        const discord = { belowCents: 1000, email: false, discord: true };
        await confirmFixtureEmail(me);
        await confirmFixtureEmail(SUBJECT.userId);
        for (const id of [me, SUBJECT.userId, OUTSIDER.userId]) await lists.set(id, 1, "wishlist");
        await lists.setAlert(me, "alpha", discord);
        await lists.setAlert(SUBJECT.userId, "alpha", { ...discord, email: true, discord: false });
        await lists.setAlert(OUTSIDER.userId, "alpha", discord);
        const alpha = { igdbId: 1, slug: "alpha", name: "ALPHA", steamAppId: "440" };
        expect(await delivery.dueGames(40)).toEqual([alpha]);
        const quote = (cents: number, igdbId = 1, steamAppId = "440") => ({
          igdbId,
          steamAppId,
          cents,
          checkedAt,
        });
        expect(await delivery.dueMembers([quote(1001)], 50)).toEqual([]);
        expect(await delivery.dueMembers([quote(1000, 1, "570")], 50)).toEqual([]);
        expect(await delivery.dueMembers([quote(1000)], 50)).toEqual([me]);
        expect(await delivery.dueMembers([], 50)).toEqual([]);
        const both = { ...discord, email: true };
        await lists.setAlert(SUBJECT.userId, "alpha", both);
        expect((await delivery.dueMembers([quote(1000)], 50)).sort()).toEqual(
          [me, SUBJECT.userId].sort(),
        );
        const ownSend = vi.fn(async (_f: unknown[]) => null);
        expect(await delivery.deliver(me, [quote(1000)], ownSend)).toBeNull();
        expect(ownSend.mock.calls[0]?.[0]).toHaveLength(1);
        expect(ownSend.mock.calls[0]?.[0]?.[0]).toEqual({
          igdbId: 1,
          slug: "alpha",
          name: "ALPHA",
          steamAppId: "440",
          priceCents: 1000,
        });
        const revoke = (member: boolean) =>
          fixture.db.update(users).set({ member }).where(eq(users.id, SUBJECT.userId));
        await revoke(false);
        const theirs = vi.fn(async (f: unknown[]) => f);
        expect(await delivery.deliver(SUBJECT.userId, [quote(1000)], theirs as never)).toBe(0);
        expect(theirs).not.toHaveBeenCalled();
        await revoke(true);
        expect(await delivery.deliver(SUBJECT.userId, [quote(1000)], theirs as never)).toBe(1);
        expect(theirs.mock.calls[0]?.[0]).toHaveLength(1);
        expect((await lists.read(SUBJECT.userId)).alerts.alpha).toEqual({
          ...both,
          discord: false,
        });
        expect((await lists.read(me)).alerts).toEqual({ alpha: discord });
        expect(await delivery.deliver(me, [quote(1000)], async () => null)).toBeNull();
        const lost = delivery.deliver(me, [quote(1000)], async () =>
          Promise.reject(new Error("lost")),
        );
        await expect(lost).rejects.toThrow("Price alert store query failed");
        expect((await lists.read(me)).alerts).toEqual({ alpha: discord });
        const url = testDatabaseUrl(process.env.DATABASE_URL!);
        const other = postgres(url.href, {
          max: 1,
          port: 5432,
          password: () => url.password,
          onnotice: () => {},
          connect_timeout: 5,
          connection: { search_path: fixture.schemaName, statement_timeout: 5_000 },
        });
        await fixture.db
          .insert(games)
          .values([published(900_001, "gamma", 570), published(900_002, "delta", 730)]);
        await lists.set(me, 900_001, "wishlist");
        await lists.setAlert(me, "gamma", { ...discord, email: true });
        await lists.set(me, 900_002, "wishlist");
        await lists.setAlert(me, "delta", discord);
        const quotes = [quote(999), quote(999, 900_001, "570")];
        try {
          await other.begin(async (tx) => {
            await tx`select pg_advisory_xact_lock(hashtextextended(${`price-alert:${me}`}, 0))`;
            expect(await delivery.deliver(me, quotes, async (f) => f)).toBe(0);
          });
          await other.begin(async (tx) => {
            await tx`select 1 from games where igdb_id = 1 for no key update`;
            expect(await delivery.deliver(me, [quote(999)], async (f) => f)).toBe(0);
          });
          const cut = async (
            rest: (fired: Fired[], current: () => Promise<Fired[]>) => unknown,
          ) => {
            const [mine] = await fixture.client<{ pid: number }[]>`select pg_backend_pid() as pid`;
            return delivery.deliver(me, [quote(999)], async (fired, current) => {
              await other`select pg_terminate_backend(${mine!.pid}, 2000)`;
              await rest(fired, current);
              return fired;
            });
          };
          // The connection dies before the message: the alert waits for the next run.
          const unsent = cut((_fired, current) => current());
          await expect(unsent).rejects.toThrow("Price alert store query failed");
          expect((await lists.read(me)).alerts.alpha).toEqual(discord);
          // It dies after the message: the alert is used up all the same.
          expect(await cut(() => {})).toBe(1);
          expect((await lists.read(me)).alerts.alpha).toBeUndefined();
          expect(await delivery.deliver(me, [quote(999)], async (f) => f)).toBe(0);
          // An alert saved again during that send is a new one.
          await lists.setAlert(me, "alpha", discord);
          const again = () => other`update member_game_lists set alert_set_at = clock_timestamp()
            where member_id = ${me} and igdb_id = 1`;
          expect(await cut(again)).toBe(0);
          expect((await lists.read(me)).alerts.alpha).toEqual(discord);
          const used = await delivery.deliver(me, quotes, async (fired, current) => {
            expect(fired.map((f) => f.igdbId)).toEqual([1, 900_001]);
            await other`update member_game_lists set alert_below_cents = 1500,
              alert_set_at = clock_timestamp() where member_id = ${me} and igdb_id = 1`;
            expect((await current()).map((f) => f.igdbId)).toEqual([900_001]);
            const gamma = { ...fired[1]! };
            fired[1]!.igdbId = 900_002;
            return [fired[0]!, fired[1]!, gamma];
          });
          expect(used).toBe(1);
        } finally {
          await other.end();
        }
        expect((await lists.read(me)).alerts).toEqual({
          alpha: { ...discord, belowCents: 1500 },
          delta: discord,
          gamma: { ...discord, email: true, discord: false },
        });
        await lists.setAlert(me, "alpha", discord);
        await fixture.db.update(games).set({ steamAppId: 731 }).where(eq(games.igdbId, 900_002));
        expect(await delivery.deliver(me, [quote(1, 900_002, "730")], async (f) => f)).toBe(0);
        const due = (await delivery.dueGames(40)).sort((a, b) => a.igdbId - b.igdbId);
        expect(due).toEqual([
          alpha,
          { igdbId: 900_002, slug: "delta", name: "DELTA", steamAppId: "731" },
        ]);
        await fixture.db.update(games).set({ allowlisted: false }).where(eq(games.igdbId, 900_002));
        expect(await delivery.deliver(me, [quote(1, 900_002, "731")], async (f) => f)).toBe(0);
        const mine = and(eq(memberGameLists.memberId, me), eq(memberGameLists.igdbId, 1));
        for (const list of ["ignored", "wishlist"] as const)
          await fixture.db.update(memberGameLists).set({ list, addedAt: sql`now()` }).where(mine);
        expect(await delivery.deliver(me, [quote(1)], async (f) => f)).toBe(0);
        expect(await delivery.dueGames(40)).toEqual([]);
      });

      it("keeps an alert off after list moves an older Worker queued behind its save", async () => {
        const lists = accountGameLists(fixture.db);
        const me = MEMBER.userId;
        const alert = { belowCents: 1000, email: false, discord: true };
        const url = testDatabaseUrl(process.env.DATABASE_URL!);
        const older = postgres(url.href, {
          max: 3,
          port: 5432,
          password: () => url.password,
          onnotice: () => {},
          connect_timeout: 5,
          connection: { search_path: fixture.schemaName, statement_timeout: 5_000 },
        });
        // The list move as Workers before migration 1050 write it, without the alert columns.
        const move = (list: string) =>
          older.begin(async (tx) => {
            await tx`select 1 from users where id = ${me} for no key update`;
            await tx`insert into member_game_lists (member_id, igdb_id, list) values (${me}, 1, ${list})
              on conflict (member_id, igdb_id) do update set list = excluded.list, added_at = case
                when member_game_lists.list = excluded.list then member_game_lists.added_at
                else now() end`;
          });
        const send = vi.fn(async (fired: Fired[]) => fired);
        const deliver = () =>
          alertDeliveryStore(fixture.db).deliver(
            me,
            [{ igdbId: 1, steamAppId: "440", cents: 900, checkedAt }],
            send,
          );
        await lists.set(me, 1, "wishlist");
        try {
          const queued: Promise<unknown>[] = [];
          await older.begin(async (tx) => {
            const writes = [
              () => lists.setAlert(me, "alpha", alert),
              () => move("ignored"),
              () => move("wishlist"),
            ];
            await tx`select 1 from users where id = ${me} for no key update`;
            for (const [index, write] of writes.entries()) {
              queued.push(write());
              await vi.waitFor(async () => {
                const waiting = await tx`select 1 from pg_locks where not granted
                  and (relation = 'users'::regclass or pg_backend_pid() = any(pg_blocking_pids(pid)))`;
                expect(waiting.length).toBe(index + 1);
              });
            }
          });
          await Promise.all(queued);
        } finally {
          await older.end();
        }
        expect((await lists.read(me)).wishlist).toHaveLength(1);
        expect((await lists.read(me)).alerts).toEqual({});
        expect(await deliver()).toBe(0);
        expect(send).not.toHaveBeenCalled();
        expect(await lists.setAlert(me, "alpha", alert)).toBe(true);
        expect(await deliver()).toBe(1);
        expect(send).toHaveBeenCalledOnce();
      });

      it("keeps the copied list date only while an alert has a channel on", async () => {
        const lists = accountGameLists(fixture.db);
        const me = MEMBER.userId;
        const both = { belowCents: 1000, email: true, discord: true };
        const email = { ...both, discord: false };
        const discord = { ...both, email: false };
        const deliver = (channel: "discord" | "email") =>
          alertDeliveryStore(fixture.db, channel).deliver(
            me,
            [{ igdbId: 1, steamAppId: "440", cents: 900, checkedAt }],
            async (fired) => fired,
          );
        const ends: [string, typeof both, () => Promise<unknown>, typeof both | null][] = [
          ["same list again", both, () => lists.set(me, 1, "wishlist"), both],
          ["Discord sent first", both, () => deliver("discord"), email],
          ["email sent first", both, () => deliver("email"), discord],
          [
            "address withdrawn",
            both,
            () => alertEmailStore(fixture.db).stop({ memberId: me }),
            discord,
          ],
          ["list move", both, () => lists.set(me, 1, "ignored"), null],
          ["cancelled", both, () => lists.setAlert(me, "alpha", null), null],
          ["stop link", both, () => stopPriceAlerts(fixture.db, me), null],
          ["last Discord sent", discord, () => deliver("discord"), null],
          ["last email sent", email, () => deliver("email"), null],
          [
            "email-only address withdrawn",
            email,
            () => alertEmailStore(fixture.db).stop({ memberId: me }),
            null,
          ],
        ];
        for (const [name, alert, end, left] of ends) {
          await alertEmailStore(fixture.db).stop({ memberId: me });
          await confirmFixtureEmail(me);
          await lists.set(me, 1, "wishlist");
          expect(await lists.setAlert(me, "alpha", alert), name).toBe(true);
          await end();
          const [row] = await fixture.db
            .select()
            .from(memberGameLists)
            .where(and(eq(memberGameLists.memberId, me), eq(memberGameLists.igdbId, 1)));
          expect(row!.alertAddedAt, name).toEqual(left && row!.addedAt);
          expect((await lists.read(me)).alerts, name).toEqual(left ? { alpha: left } : {});
        }
      });

      it("confirms a live address once, scopes withdrawal and cascades erasure", async () => {
        const db = fixture.db;
        const email = alertEmailStore(db);
        const lists = accountGameLists(db);
        const memberId = MEMBER.userId;
        const alerts = { belowCents: 500, discord: true, email: true };
        const discord = { ...alerts, email: false };
        await lists.set(memberId, 1, "wishlist");
        await confirmFixtureEmail(SUBJECT.userId);
        expect(await lists.setAlert(memberId, "alpha", alerts)).toBe(false);
        expect(await lists.setAlert(memberId, "alpha", discord)).toBe(true);
        const seedLegacyEmailAlert = () =>
          db
            .update(memberGameLists)
            .set({ alertEmail: true })
            .where(and(eq(memberGameLists.memberId, memberId), eq(memberGameLists.igdbId, 1)));
        await seedLegacyEmailAlert();
        const first = (await email.request(memberId, "first@example.test"))!;
        expect((await lists.read(memberId)).alerts.alpha).toEqual({ ...alerts, email: false });
        expect(await email.request(memberId, "first@example.test")).toEqual(first);
        expect(await email.status(memberId)).toBe("pending");
        const price = [{ igdbId: 1, steamAppId: "440", cents: 100, checkedAt }];
        const mail = alertDeliveryStore(db, "email");
        const send = vi.fn(async (fired: Fired[]) => fired);
        expect(await lists.setAlert(memberId, "alpha", alerts)).toBe(false);
        expect((await lists.read(memberId)).alerts.alpha).toEqual(discord);
        await seedLegacyEmailAlert();
        expect(await mail.dueMembers(price, 5)).toEqual([]);
        expect(await mail.deliver(memberId, price, send)).toBe(0);
        expect(send).not.toHaveBeenCalled();
        const current = (await email.request(memberId, "new@example.test"))!;
        expect(await email.confirm(first.id)).toBe(false);
        expect(await email.stop({ id: first.id })).toBe(false);
        expect(await email.confirm(current.id)).toBe(true);
        expect(await email.confirm(current.id)).toBe(false);
        expect(await email.status(memberId)).toBe("confirmed");
        expect(await email.request(memberId, "different@example.test")).toBeNull();
        expect(await lists.setAlert(memberId, "alpha", alerts)).toBe(true);
        expect(await mail.deliver(memberId, price, send)).toBe(1);
        expect(send).toHaveBeenCalledWith(expect.any(Array), expect.any(Function), {
          id: current.id,
          address: "new@example.test",
        });
        expect((await lists.read(memberId)).alerts.alpha).toEqual({ ...alerts, email: false });
        await lists.setAlert(memberId, "alpha", alerts);
        expect(await email.stop({ id: current.id })).toBe(true);
        expect(await email.status(memberId)).toBe("off");
        expect(await lists.setAlert(memberId, "alpha", alerts)).toBe(false);
        expect((await lists.read(memberId)).alerts.alpha).toEqual({ ...alerts, email: false });
        const pending = (await email.request(memberId, "expired@example.test"))!;
        await db
          .update(memberAlertEmails)
          .set({ expiresAt: new Date(0) })
          .where(eq(memberAlertEmails.id, pending.id));
        expect(await email.confirm(pending.id)).toBe(false);
        expect(await email.status(memberId)).toBe("off");
        await db.delete(users).where(eq(users.id, memberId));
        expect(await db.$count(memberAlertEmails, eq(memberAlertEmails.memberId, memberId))).toBe(
          0,
        );
      });

      it("stops every price alert a member has from their stop link, and only theirs", async () => {
        const lists = accountGameLists(fixture.db);
        const delivery = alertDeliveryStore(fixture.db);
        const me = MEMBER.userId;
        const both = { belowCents: 1000, email: true, discord: true };
        const emailOnly = { ...both, discord: false };
        const discordOnly = { ...both, email: false };
        await fixture.db
          .insert(games)
          .values([published(900_001, "gamma", 570), published(900_002, "delta", 730)]);
        const setAll = async () => {
          await confirmFixtureEmail(me);
          for (const [slug, id, alert] of [
            ["alpha", 1, both],
            ["gamma", 900_001, emailOnly],
            ["delta", 900_002, discordOnly],
          ] as const) {
            await lists.set(me, id, "wishlist");
            await lists.setAlert(me, slug, alert);
          }
        };
        await setAll();
        await confirmFixtureEmail(SUBJECT.userId);
        await lists.set(SUBJECT.userId, 1, "wishlist");
        await lists.setAlert(SUBJECT.userId, "alpha", both);
        expect(await stopPriceAlerts(fixture.db, me)).toBe(3);
        expect((await lists.read(me)).alerts).toEqual({});
        expect((await lists.read(me)).wishlist).toHaveLength(3);
        expect((await lists.read(SUBJECT.userId)).alerts).toEqual({ alpha: both });
        expect(await stopPriceAlerts(fixture.db, me)).toBe(0);
        const url = testDatabaseUrl(process.env.DATABASE_URL!);
        const other = postgres(url.href, {
          max: 1,
          port: 5432,
          password: () => url.password,
          onnotice: () => {},
          connect_timeout: 5,
          connection: { search_path: fixture.schemaName, statement_timeout: 5_000 },
        });
        const otherDb = drizzle(other) as unknown as typeof fixture.db;
        const quotes = [
          { igdbId: 1, steamAppId: "440", cents: 999, checkedAt },
          { igdbId: 900_002, steamAppId: "730", cents: 999, checkedAt },
        ];
        try {
          await setAll();
          const early = await delivery.deliver(me, quotes, async (_f, current) => {
            expect(await stopPriceAlerts(otherDb, me)).toBe(3);
            return current();
          });
          expect(early).toBeNull();
          expect((await lists.read(me)).alerts).toEqual({});
          await setAll();
          const late = await delivery.deliver(me, quotes, async (_f, current) => {
            const named = await current();
            expect(named).toHaveLength(2);
            expect(await stopPriceAlerts(otherDb, me)).toBe(3);
            return named;
          });
          expect(late).toBe(0);
          expect((await lists.read(me)).alerts).toEqual({});
          await setAll();
          expect(await delivery.deliver(me, quotes, async (f) => f)).toBe(2);
          expect(await stopPriceAlerts(otherDb, me)).toBe(2);
          expect((await lists.read(me)).alerts).toEqual({});
          expect((await lists.read(me)).wishlist).toHaveLength(3);
        } finally {
          await other.end();
        }
      });

      it("keeps an alert whose quote our own newer Steam check has overtaken, even mid-send", async () => {
        const lists = accountGameLists(fixture.db);
        const delivery = alertDeliveryStore(fixture.db);
        const me = MEMBER.userId;
        const alert = { belowCents: 1000, email: false, discord: true };
        const quotes = [{ igdbId: 1, steamAppId: "440", cents: 900, checkedAt }];
        const url = testDatabaseUrl(process.env.DATABASE_URL!);
        const other = postgres(url.href, {
          max: 1,
          port: 5432,
          password: () => url.password,
          connect_timeout: 5,
          connection: { search_path: fixture.schemaName, statement_timeout: 5_000 },
        });
        const steamCheck = (cents: number, observedAt: string, currency = "USD") =>
          other`insert into game_deals (igdb_id, store_key, offer_key, currency, price_minor,
              product_url, observed_at, valid_until)
            values (1, 'steam', '440', ${currency}, ${cents},
              'https://store.steampowered.com/app/440', ${observedAt}, now() + interval '10 minutes')
            on conflict (store_key, offer_key, currency) do update
            set price_minor = excluded.price_minor, observed_at = excluded.observed_at`;
        const shown: number[][] = [];
        const deliver = (during = async (): Promise<unknown> => null) =>
          delivery.deliver(me, quotes, async (_fired, current) => {
            await during();
            const live = await current();
            shown.push(live.map((f) => f.priceCents));
            return live;
          });
        const before = minutesAgo(180);
        const after = minutesAgo(20);
        const later = minutesAgo(10);
        await lists.set(me, 1, "wishlist");
        await lists.setAlert(me, "alpha", alert);
        try {
          await steamCheck(3999, after);
          expect(await delivery.dueMembers(quotes, 5)).toEqual([]);
          expect(await deliver()).toBe(0);
          await steamCheck(3999, before);
          await steamCheck(3999, after, "EUR");
          expect(await deliver(() => steamCheck(3999, after))).toBeNull();
          expect(shown).toEqual([[]]);
          expect((await lists.read(me)).alerts).toEqual({ alpha: alert });
          await steamCheck(950, later);
          expect(await deliver()).toBe(1);
          expect(shown).toEqual([[], [950]]);
          expect((await lists.read(me)).alerts).toEqual({});
        } finally {
          await other.end();
          await fixture.db.delete(gameDeals);
        }
      });

      it.each(["expired", "paused"])(
        "keeps both alerts when a Steam offer is %s",
        async (state) => {
          const { db, client } = fixture;
          const lists = accountGameLists(db);
          const me = MEMBER.userId;
          const alert = { belowCents: 1000, discord: true, email: true };
          const quote = { igdbId: 1, steamAppId: "440", cents: 3999, checkedAt };
          const sale = { ...quote, cents: 820, checkedAt: minutesAgo(1) };
          await confirmFixtureEmail(me);
          await lists.set(me, 1, "wishlist");
          await lists.setAlert(me, "alpha", alert);
          try {
            const observedAt = minutesAgo(state === "expired" ? 40 : 20);
            await client`insert into game_deals (igdb_id, store_key, offer_key, currency, price_minor,
              product_url, observed_at, valid_until)
            values (1, 'steam', '440', 'USD', 899, 'https://store.steampowered.com/app/440',
              ${observedAt}, ${observedAt}::timestamptz + interval '30 minutes')`;
            if (state === "paused")
              await client`update store_affiliate_configs set enabled = false where store_key = 'steam'`;
            const send = vi.fn(async (fired: Fired[]) => fired);
            const channels = [alertDeliveryStore(db), alertDeliveryStore(db, "email")];
            for (const channel of channels) {
              expect(await channel.deliver(me, [quote], send)).toBe(0);
              expect(await channel.dueMembers([quote], 5)).toEqual([]);
            }
            expect(send).not.toHaveBeenCalled();
            expect((await lists.read(me)).alerts).toEqual({ alpha: alert });
            for (const channel of channels) expect(await channel.deliver(me, [sale], send)).toBe(1);
            expect(send.mock.calls.map(([fired]) => fired[0]?.priceCents)).toEqual([820, 820]);
            expect((await lists.read(me)).alerts).toEqual({});
          } finally {
            await client`update store_affiliate_configs set enabled = true where store_key = 'steam'`;
            await db.delete(gameDeals);
          }
        },
      );

      it("sends an alert once a game is free, which Game Data API lists without a price", async () => {
        const lists = accountGameLists(fixture.db);
        const me = MEMBER.userId;
        const alert = { belowCents: 1000, email: false, discord: true };
        const listed = { region: "us", status: "no_price", price: null };
        const gda = {
          steamPrices: async () => ({ ok: true, data: { store: "steam", prices: [listed] } }),
        } as unknown as GdaClient;
        const posted: (string | null)[] = [];
        const run = () =>
          deliverPriceAlerts({
            store: alertDeliveryStore(fixture.db),
            gda,
            dm: async () => async (content) => {
              const text = await content();
              posted.push(text);
              return text === null ? "skip" : "sent";
            },
            stopUrl: async () => "https://togetherweown.com/alerts/stop?t=stop",
            now: Date.now(),
          });
        const steamCheck = (priceMinor: number, validUntil: Date) =>
          fixture.db.insert(gameDeals).values({
            igdbId: 1,
            storeKey: "steam",
            offerKey: "440",
            currency: "USD",
            priceMinor,
            productUrl: "https://store.steampowered.com/app/440",
            observedAt: new Date(validUntil.getTime() - 30 * 60_000),
            validUntil,
          });
        const current = new Date(Date.now() + 20 * 60_000);
        vi.spyOn(console, "info").mockImplementation(() => {});
        await lists.set(me, 1, "wishlist");
        await lists.setAlert(me, "alpha", alert);
        try {
          for (const [cents, until] of [
            [0, new Date(Date.now() - 60_000)],
            [900, current],
          ] as const) {
            await steamCheck(cents, until);
            expect(await run()).toMatchObject({ games: 1, priced: 0, members: 0 });
            await fixture.db.delete(gameDeals);
          }
          expect((await lists.read(me)).alerts).toEqual({ alpha: alert });
          await steamCheck(0, current);
          expect(await run()).toMatchObject({ priced: 0, members: 1, sent: 1, fired: 1 });
          expect(posted).toEqual([expect.stringMatching(/^- ALPHA: \$0\.00 on Steam /)]);
          expect((await lists.read(me)).alerts).toEqual({});
        } finally {
          await fixture.db.delete(gameDeals);
        }
      });

      it("keeps a free-game alert when its zero offer expires during delivery", async () => {
        const { db, client } = fixture;
        const lists = accountGameLists(db);
        const me = MEMBER.userId;
        const alert = { belowCents: 1000, email: false, discord: true };
        const gda = {
          steamPrices: async (appId: string) => ({
            ok: true,
            data: {
              store: "steam",
              prices: [
                appId === "440"
                  ? { region: "us", status: "no_price", price: null }
                  : {
                      region: "us",
                      status: "priced",
                      checkedAt: minutesAgo(1),
                      price: { currency: "USD", exponent: 2, initialMinor: 1500, finalMinor: 500 },
                    },
              ],
            },
          }),
        } as unknown as GdaClient;
        const posted: (string | null)[] = [];
        vi.spyOn(console, "info").mockImplementation(() => {});
        await client`update games set steam_app_id = 570 where igdb_id = 2`;
        await lists.set(me, 1, "wishlist");
        await lists.set(me, 2, "wishlist");
        await lists.setAlert(me, "alpha", alert);
        await lists.setAlert(me, "beta", alert);
        try {
          await client`insert into game_deals (igdb_id, store_key, offer_key, currency, price_minor,
              product_url, observed_at, valid_until)
            values (1, 'steam', '440', 'USD', 0, 'https://store.steampowered.com/app/440',
              clock_timestamp() - interval '30 minutes', clock_timestamp() + interval '200 milliseconds')`;
          const tally = await deliverPriceAlerts({
            store: alertDeliveryStore(db),
            gda,
            dm: async () => async (content) => {
              await new Promise((resolve) => setTimeout(resolve, 350));
              const text = await content();
              posted.push(text);
              return text === null ? "skip" : "sent";
            },
            stopUrl: async () => "https://togetherweown.com/alerts/stop?t=stop",
            now: Date.now(),
          });
          expect(tally).toMatchObject({ games: 2, priced: 1, members: 1, sent: 1, fired: 1 });
          expect(posted).toEqual([expect.stringMatching(/^- BETA: \$5\.00 on Steam /)]);
          expect(posted[0]).not.toContain("ALPHA");
          expect((await lists.read(me)).alerts).toEqual({ alpha: alert });
        } finally {
          await db.delete(gameDeals);
        }
      });

      it("reads owned games only from the opted-in Steam import of catalog games", async () => {
        const store = accountGameLists(fixture.db);
        const me = MEMBER.userId;
        await fixture.db
          .insert(memberSteamLinks)
          .values({ memberId: me, steamId64: "76561197960265729", syncOptIn: true });
        await fixture.db.insert(memberSteamGames).values([
          { memberId: me, appId: 440, playtimeMinutes: 90 },
          { memberId: me, appId: 570, playtimeMinutes: 10 },
        ]);
        expect((await store.read(me)).owned).toEqual({
          complete: true,
          games: [entry(1, "alpha")],
        });
        expect((await store.read(OUTSIDER.userId)).owned).toEqual({ complete: true, games: [] });
        await fixture.db
          .insert(memberSteamLinks)
          .values({ memberId: SUBJECT.userId, steamId64: "76561197960265730", syncOptIn: false });
        await fixture.db
          .insert(memberSteamGames)
          .values({ memberId: SUBJECT.userId, appId: 440, playtimeMinutes: 5 });
        expect((await store.read(SUBJECT.userId)).owned).toEqual({ complete: true, games: [] });
      });

      it("caps new rows per account but still moves an existing entry", async () => {
        const store = accountGameLists(fixture.db);
        const me = MEMBER.userId;
        const filler = Array.from(
          { length: MAX_ACCOUNT_GAME_LIST_ROWS - 1 },
          (_, i) => 900_000 + i,
        );
        await fixture.db.insert(games).values(filler.map((id) => published(id, `filler-${id}`)));
        await fixture.db
          .insert(memberGameLists)
          .values(filler.map((igdbId) => ({ memberId: me, igdbId, list: "wishlist" as const })));
        const url = testDatabaseUrl(process.env.DATABASE_URL!);
        const holder = postgres(url.href, {
          max: 1,
          port: 5432,
          password: () => url.password,
          onnotice: () => {},
          connect_timeout: 5,
          connection: { search_path: fixture.schemaName, statement_timeout: 5_000 },
        });
        const [backend] = await fixture.client<{ pid: number }[]>`select pg_backend_pid() as pid`;
        const pid = backend!.pid;
        let pending: Promise<boolean> | undefined;
        try {
          await holder.begin(async (tx) => {
            await tx`select id from users where id = ${me} for no key update`;
            await tx`insert into member_game_lists (member_id, igdb_id, list) values (${me}, 1, 'wishlist')`;
            pending = store.set(me, 2, "wishlist");
            pending.catch(() => {});
            for (let i = 0; ; i++) {
              const [row] = await tx<{ blocked: boolean }[]>`
                select pg_backend_pid() = any(pg_blocking_pids(${pid})) as blocked`;
              if (row?.blocked) break;
              if (i > 100) throw new Error("the second add never waited on the account lock");
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
          });
        } finally {
          await holder.end({ timeout: 5 });
        }
        expect(await pending).toBe(false);
        const rows = await fixture.db.$count(memberGameLists, eq(memberGameLists.memberId, me));
        expect(rows).toBe(MAX_ACCOUNT_GAME_LIST_ROWS);
        expect(await store.set(me, 900_000, "ignored")).toBe(true);
        expect(await store.set(SUBJECT.userId, 2, "wishlist")).toBe(true);
        await fixture.db.update(games).set({ allowlisted: false }).where(eq(games.igdbId, 900_001));
        expect(await store.set(me, 2, "wishlist")).toBe(true);
        expect(await fixture.db.$count(memberGameLists, eq(memberGameLists.memberId, me))).toBe(
          MAX_ACCOUNT_GAME_LIST_ROWS,
        );
      });

      it("lets the owner remove delisted entries, by slug or by purge", async () => {
        const store = accountGameLists(fixture.db);
        const me = MEMBER.userId;
        const listed = (id: number, allowlisted: boolean) =>
          fixture.db.update(games).set({ allowlisted }).where(eq(games.igdbId, id));
        await store.set(me, 1, "wishlist");
        await store.set(me, 2, "ignored");
        await store.set(SUBJECT.userId, 1, "wishlist");
        await listed(1, false);
        await store.remove(me, "alpha");
        await listed(1, true);
        expect(await store.read(me)).toEqual({
          wishlist: [],
          ignored: [entry(2, "beta")],
          owned: { complete: true, games: [] },
          hidden: [],
          alerts: {},
          unpriced: [],
        });
        expect((await store.read(SUBJECT.userId)).wishlist).toEqual([entry(1, "alpha")]);
        await listed(2, false);
        expect((await store.read(me)).hidden).toEqual([entry(2, "beta")]);
        await store.remove(me, "nope");
        await listed(2, true);
        expect((await store.read(me)).ignored).toEqual([]);
      });

      it("decides the purge and the save from one snapshot", async () => {
        const store = accountGameLists(fixture.db);
        const me = MEMBER.userId;
        await store.set(me, 1, "wishlist");
        await fixture.db.update(games).set({ allowlisted: false }).where(eq(games.igdbId, 1));
        const url = testDatabaseUrl(process.env.DATABASE_URL!);
        const holder = postgres(url.href, {
          max: 1,
          port: 5432,
          password: () => url.password,
          onnotice: () => {},
          connect_timeout: 5,
          connection: { search_path: fixture.schemaName, statement_timeout: 5_000 },
        });
        const [backend] = await fixture.client<{ pid: number }[]>`select pg_backend_pid() as pid`;
        let pending: Promise<boolean> | undefined;
        try {
          await holder.begin(async (tx) => {
            await tx`select 1 from member_game_lists where member_id = ${me} for update`;
            pending = store.set(me, 1, "ignored");
            pending.catch(() => {});
            for (let i = 0; ; i++) {
              const [row] = await tx<{ blocked: boolean }[]>`
                select pg_backend_pid() = any(pg_blocking_pids(${backend!.pid})) as blocked`;
              if (row?.blocked) break;
              if (i > 100) throw new Error("the save never waited on the hidden row");
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
            await tx`update games set allowlisted = true where igdb_id = 1`;
          });
        } finally {
          await holder.end({ timeout: 5 });
        }
        expect(await pending).toBe(false);
        expect((await store.read(me)).wishlist).toEqual([entry(1, "alpha")]);
      });

      it("copies only absent chosen games, even when the member chooses between read and write", async () => {
        const store = accountGameLists(fixture.db);
        const me = MEMBER.userId;
        const alert = { belowCents: 999, email: true, discord: false };
        await confirmFixtureEmail(me);
        await fixture.db
          .insert(games)
          .values([published(900_100, "gamma"), published(900_101, "delta")]);
        const standard = {
          store: "steam",
          productId: "41",
          region: "us",
          edition: "Standard",
          platform: "PC",
          state: "missing",
          price: null,
          checkedAt: null,
        } as const;
        expect(await store.saveEdition(me, 2, standard)).toBe(true);
        const guest = (slug: string, productId: string) => ({
          store: "steam",
          productId,
          region: "us",
          slug,
          name: slug.toUpperCase(),
          edition: "Deluxe",
          platform: "PC",
        });
        const browser = [
          guest("alpha", "1"),
          guest("beta", "2"),
          guest("gamma", "3"),
          guest("delta", "4"),
          guest("delta", "5"),
        ];
        const chosen = new Set(browser.map(guestGameKey));
        // The member's own choices land after the copy read their lists and before it writes.
        const account = {
          ...store,
          find: async (slug: string) => {
            if (slug === "alpha") {
              expect(await store.set(me, 1, "wishlist")).toBe(true);
              expect(await store.setAlert(me, "alpha", alert)).toBe(true);
            }
            if (slug === "beta") expect(await store.set(me, 2, "ignored")).toBe(true);
            return store.find(slug);
          },
        };
        const url = testDatabaseUrl(process.env.DATABASE_URL!);
        const holder = postgres(url.href, {
          max: 1,
          port: 5432,
          password: () => url.password,
          onnotice: () => {},
          connect_timeout: 5,
          connection: { search_path: fixture.schemaName, statement_timeout: 5_000 },
        });
        const [backend] = await fixture.client<{ pid: number }[]>`select pg_backend_pid() as pid`;
        const rows = () =>
          fixture.db
            .select()
            .from(memberGameLists)
            .where(eq(memberGameLists.memberId, me))
            .orderBy(memberGameLists.igdbId);
        let pending: ReturnType<typeof copyGuestGames> | undefined;
        try {
          // A concurrent Ignore holds the member's lock while the copy tries to add gamma.
          await holder.begin(async (tx) => {
            await tx`select id from users where id = ${me} for no key update`;
            await tx`insert into member_game_lists (member_id, igdb_id, list) values (${me}, 900100, 'ignored')`;
            pending = copyGuestGames(account, me, browser, chosen);
            pending.catch(() => {});
            for (let i = 0; ; i++) {
              const [row] = await tx<{ blocked: boolean }[]>`
                select pg_backend_pid() = any(pg_blocking_pids(${backend!.pid})) as blocked`;
              if (row?.blocked) break;
              if (i > 200) throw new Error("the copy never waited on the member's ignore");
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
          });
        } finally {
          await holder.end({ timeout: 5 });
        }
        const result = await pending!;
        const after = await rows();
        expect(after.map(({ igdbId, list }) => [igdbId, list])).toEqual([
          [1, "wishlist"],
          [2, "ignored"],
          [900_100, "ignored"],
          [900_101, "wishlist"],
        ]);
        expect((await store.read(me)).alerts).toEqual({ alpha: alert });
        expect(result).toEqual({ copied: ["delta"], kept: ["alpha", "beta", "gamma"], failed: [] });
        expect(await store.readEditions(me)).toMatchObject([{ slug: "beta", productId: "41" }]);

        expect(await copyGuestGames(store, me, browser, chosen)).toEqual({
          copied: [],
          kept: [],
          failed: [],
        });
        expect(await rows()).toEqual(after);

        expect(await store.set(me, 900_100, "wishlist")).toBe(true);
        expect((await store.read(me)).wishlist.map((g) => g.slug).sort()).toEqual([
          "alpha",
          "delta",
          "gamma",
        ]);
      });

      it("refuses a copy past the account capacity and keeps every existing row", async () => {
        const store = accountGameLists(fixture.db);
        const me = MEMBER.userId;
        const filler = Array.from({ length: MAX_ACCOUNT_GAME_LIST_ROWS }, (_, i) => 900_000 + i);
        await fixture.db.insert(games).values(filler.map((id) => published(id, `filler-${id}`)));
        await fixture.db
          .insert(memberGameLists)
          .values(filler.map((igdbId) => ({ memberId: me, igdbId, list: "ignored" as const })));
        const beta = {
          store: "steam",
          productId: "2",
          region: "us",
          slug: "beta",
          name: "BETA",
          edition: null,
          platform: null,
        };
        expect(await copyGuestGames(store, me, [beta], new Set([guestGameKey(beta)]))).toEqual({
          copied: [],
          kept: [],
          failed: ["beta"],
        });
        expect(await fixture.db.$count(memberGameLists, eq(memberGameLists.memberId, me))).toBe(
          MAX_ACCOUNT_GAME_LIST_ROWS,
        );
        expect(await store.set(me, 900_000, "wishlist")).toBe(true);
      });

      it("clears delisted entries only when the copy adds a game", async () => {
        const store = accountGameLists(fixture.db);
        const me = MEMBER.userId;
        await fixture.db.insert(memberGameLists).values([
          { memberId: me, igdbId: 5, list: "wishlist" },
          { memberId: me, igdbId: 1, list: "ignored" },
        ]);
        const delisted = () =>
          fixture.db.$count(
            memberGameLists,
            and(eq(memberGameLists.memberId, me), eq(memberGameLists.igdbId, 5)),
          );
        expect(await store.add(me, 1)).toBe("kept");
        expect(await store.add(me, 3)).toBe("refused");
        expect(await delisted()).toBe(1);
        expect(await store.add(me, 2)).toBe("added");
        expect(await delisted()).toBe(0);
        expect((await store.read(me)).ignored).toEqual([entry(1, "alpha")]);
      });

      it("cascades erasure and catalog removal", async () => {
        const store = accountGameLists(fixture.db);
        await store.set(MEMBER.userId, 1, "wishlist");
        await store.set(MEMBER.userId, 2, "ignored");
        await store.set(SUBJECT.userId, 1, "wishlist");
        await fixture.db.delete(games).where(eq(games.igdbId, 2));
        await fixture.db.delete(users).where(eq(users.id, SUBJECT.userId));
        expect(await fixture.db.select().from(memberGameLists)).toMatchObject([
          { memberId: MEMBER.userId, igdbId: 1, list: "wishlist" },
        ]);
      });

      it("serves the owner's profile with an active price alert until it is cancelled", async () => {
        const store = accountGameLists(fixture.db);
        const me = MEMBER.userId;
        const alert = { belowCents: 2000, email: false, discord: true };
        const flags = {
          ADMIN_DB: fixture.db,
          ACCOUNT_GAME_LISTS_ENABLED: "true",
          ACCOUNT_PRICE_ALERTS_ENABLED: "true",
          IGDB_GAMES_ENABLED: "true",
          STEAM_LINKING_ENABLED: "true",
        } as never;
        const profile = async () => {
          const response = await memberReadResponse(
            { method: "GET", route: "/profile" },
            { resource: "profile", action: "view", route: "profile", viewer: me },
            (access) => recordAccess(fixture.db, access),
            async () =>
              Response.json(
                await ownerGamesFor(flags, me, new URL("https://next.example.test/profile")),
              ),
          );
          expect(response.status).toBe(200);
          return (await response.json()) as { version: string; lists: { alerts: object } };
        };
        await store.set(me, 1, "wishlist");
        expect(await store.setAlert(me, "alpha", alert)).toBe(true);
        const shown = await profile();
        expect(shown.lists.alerts).toEqual({ alpha: alert });
        expect(await store.steamApps(me, ["alpha"])).toEqual(new Map([["alpha", "440"]]));
        expect(await store.steamApps(SUBJECT.userId, ["alpha"])).toEqual(new Map());
        expect(await store.setAlert(me, "alpha", null)).toBe(true);
        const cancelled = await profile();
        expect(cancelled.lists.alerts).toEqual({});
        expect(cancelled.version).not.toBe(shown.version);
      });

      it("reads through the member-read boundary with the owner key audited", async () => {
        const store = accountGameLists(memberReadDb(fixture.db));
        await accountGameLists(fixture.db).set(MEMBER.userId, 1, "wishlist");
        const response = await memberReadResponse(
          { method: "GET", route: "/profile" },
          { resource: "profile", action: "view", route: "profile", viewer: MODERATOR.userId },
          (access) => recordAccess(fixture.db, access),
          async () => Response.json(await store.read(MEMBER.userId)),
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ wishlist: [entry(1, "alpha")] });
        expect(await fixture.db.select().from(memberDataAccessLogs)).toMatchObject([
          { subjectUserIds: [MEMBER.userId] },
        ]);
      });
    });

    describe("game review storage", () => {
      let pool: MemberDataFixture;
      let pruneClient: ReturnType<typeof postgres>;
      const GAME = 910_001;
      const OTHER_GAME = 910_002;
      beforeAll(async () => {
        const url = testDatabaseUrl(process.env.DATABASE_URL!);
        pool = await createMemberDataFixture(url.href, { max: 2 });
        pruneClient = postgres(url.href, {
          max: 1,
          password: () => url.password,
          connect_timeout: 5,
          connection: { search_path: pool.schemaName, statement_timeout: 5_000 },
        });
      });
      beforeEach(async () => {
        await pool.reset();
        await pool.db.delete(accountRetention);
        await pool.db.delete(accountRetentionStart);
        await seed(pool.db);
        const fetchedAt = new Date("2026-12-01T00:00:00Z");
        const staleAt = new Date("2026-12-08T00:00:00Z");
        await pool.db.insert(games).values([
          {
            igdbId: GAME,
            slug: "review-alpha",
            allowlisted: true,
            name: "Alpha",
            fetchedAt,
            staleAt,
          },
          { igdbId: OTHER_GAME, slug: "review-beta" },
        ]);
      });
      afterEach(() => pool?.db.delete(games).where(gte(games.igdbId, GAME)));
      afterAll(async () => {
        await pruneClient?.end({ timeout: 1 });
        await pool?.dispose();
      });

      const review = (memberId: string, extra: Partial<typeof gameReviews.$inferInsert> = {}) =>
        pool.db
          .insert(gameReviews)
          .values({ memberId, igdbId: GAME, rating: 4, ...extra })
          .returning();

      it("starts pending and enforces rating, body, status and one review per game", async () => {
        const [row] = await review(MEMBER.userId, { body: "Good co-op." });
        expect(row).toMatchObject({ status: "pending", rating: 4, body: "Good co-op." });
        const bad = [{ rating: 0 }, { rating: 6 }, { body: " \t\n" }, { body: "x".repeat(2001) }];
        for (const extra of [...bad, { status: "deleted" as never }])
          await expect(review(SUBJECT.userId, extra)).rejects.toThrow();
        await expect(review(MEMBER.userId)).rejects.toThrow();
        await expect(review(MEMBER.userId, { igdbId: OTHER_GAME })).resolves.toHaveLength(1);
      });

      it("erases a member's reviews and filed reports, and catalog removal drops reviews", async () => {
        const [mine] = await review(MEMBER.userId);
        const [theirs] = await review(SUBJECT.userId);
        await pool.db.insert(gameReviewReports).values([
          { reviewId: mine!.id, reporterId: SUBJECT.userId, reason: "spam" },
          { reviewId: theirs!.id, reporterId: MEMBER.userId, reason: "spoiler" },
          { reviewId: theirs!.id, reporterId: MODERATOR.userId, reason: "abuse" },
        ]);
        await pool.db.delete(users).where(eq(users.id, MEMBER.userId));
        expect(await pool.db.select({ id: gameReviews.id }).from(gameReviews)).toEqual([
          { id: theirs!.id },
        ]);
        expect(await pool.db.select().from(gameReviewReports)).toMatchObject([
          { reviewId: theirs!.id, reporterId: MODERATOR.userId },
        ]);
        await pool.db.delete(games).where(eq(games.igdbId, GAME));
        expect(await pool.db.$count(gameReviews)).toBe(0);
        expect(await pool.db.$count(gameReviewReports)).toBe(0);
      });

      it("fulfils a verified request for one review by a former member of a delisted game", async () => {
        await pool.db.update(users).set({ member: false }).where(eq(users.id, MEMBER.userId));
        await pool.db.update(games).set({ allowlisted: false }).where(eq(games.igdbId, GAME));
        const [target] = await review(MEMBER.userId, {
          status: "hidden",
          createdAt: new Date("2025-01-01T12:00:00Z"),
        });
        const [otherGame] = await review(MEMBER.userId, { igdbId: OTHER_GAME });
        const [otherAuthor] = await review(SUBJECT.userId);
        await pool.db.insert(gameReviewReports).values([
          { reviewId: target!.id, reporterId: SUBJECT.userId, reason: "spam" },
          { reviewId: otherAuthor!.id, reporterId: MEMBER.userId, reason: "spoiler" },
        ]);
        const sessions = createMemorySessionStore();
        const cookie = await cookieFor(sessions, MODERATOR);
        const remove = (game = "review-alpha") =>
          fetchKitGameReviewQueue(
            new Request(`${env.APP_URL}/admin/game-reviews`, {
              method: "POST",
              headers: { cookie, origin: env.APP_URL, "content-type": "application/json" },
              body: JSON.stringify({
                member: MEMBER.userId,
                game,
                requestedAt: "2025-01-02T12:00:00.000Z",
              }),
            }),
            {
              ...env,
              GAME_REVIEWS_ENABLED: "true",
              IGDB_GAMES_ENABLED: "true",
              ADMIN_DB: pool.db,
              SESSION_STORE: sessions,
              THROTTLE_STORE: vi.fn(async () => null),
            } as never,
            "req-review-delete",
          );
        const unmatched = await remove("review-missing");
        expect(unmatched.status).toBe(200);
        expect(await unmatched.json()).toEqual({ deleted: false });
        expect(await pool.db.$count(gameReviews, eq(gameReviews.id, target!.id))).toBe(1);
        const deleted = await remove();
        expect(deleted.status).toBe(200);
        expect(await deleted.json()).toEqual({ deleted: true });
        expect(await (await remove()).json()).toEqual({ deleted: false });
        expect((await pool.db.select().from(gameReviews)).map((row) => row.id).sort()).toEqual(
          [otherGame!.id, otherAuthor!.id].sort(),
        );
        expect(await pool.db.select().from(gameReviewReports)).toMatchObject([
          { reviewId: otherAuthor!.id, reporterId: MEMBER.userId },
        ]);
        expect(await pool.db.select().from(activityLog)).toMatchObject([
          {
            description: "admin.game-reviews.decide",
            subjectId: target!.id,
            causerId: MODERATOR.userId,
            properties: { status: { before: "hidden", after: "deleted" } },
          },
        ]);
        expect(await pool.db.$count(users, eq(users.id, MEMBER.userId))).toBe(1);
        const [replacement] = await review(MEMBER.userId);
        expect(await (await remove()).json()).toEqual({ deleted: false });
        expect(await pool.db.$count(gameReviews, eq(gameReviews.id, replacement!.id))).toBe(1);
        expect(await pool.db.$count(activityLog)).toBe(1);
      });

      it("publishes visible reviews without authors and scores only from three of them", async () => {
        const store = gameReviewStore(pool.db);
        const rows: (typeof gameReviews.$inferSelect)[] = [];
        for (const [i, actor] of [MEMBER, SUBJECT, MODERATOR].entries())
          rows.push((await review(actor.userId, { rating: i + 3, body: `r${i}` }))[0]!);
        await review(OUTSIDER.userId, {
          igdbId: OTHER_GAME,
          body: "Other game",
          status: "visible",
        });
        expect(await reviewSection(store, OUTSIDER.userId, "review-alpha")).toEqual({
          score: null,
          reviews: [],
          writer: true,
          own: null,
        });
        const [hidden] = await review(OUTSIDER.userId, { rating: 1, status: "hidden" });
        const own = { id: hidden!.id, rating: 1, body: null, status: "hidden" };
        expect(await store.publicReviews("review-alpha")).toEqual({ score: null, reviews: [] });
        expect(await reviewSection(store, OUTSIDER.userId, "review-alpha")).toEqual({
          score: null,
          reviews: [],
          writer: true,
          own,
        });
        for (const row of rows.slice(0, 2))
          expect(await store.setStatus(row.id, row.updatedAt, "visible", MODERATOR.userId)).toBe(
            true,
          );
        const two = await store.publicReviews("review-alpha");
        expect(two.score).toBeNull();
        expect(Object.keys(two.reviews[0]!).sort()).toEqual(["body", "createdAt", "id", "rating"]);
        await store.setStatus(rows[2]!.id, rows[2]!.updatedAt, "visible", MODERATOR.userId);
        const feed = await store.publicReviews("review-alpha");
        expect(feed.score).toEqual({ average: 4, count: 3 });
        expect(await reviewSection(store, OUTSIDER.userId, "review-alpha")).toEqual({
          ...feed,
          writer: true,
          own,
        });
        expect(await reviewSection(store, 401, "review-alpha")).toEqual({
          ...feed,
          writer: false,
          own: null,
        });
        expect(await reviewSection(store, OUTSIDER.userId, "review-beta")).toEqual({
          score: null,
          reviews: [],
          writer: true,
          own: null,
        });
      });

      it("records reports without hiding the review and clears them on a decision", async () => {
        const store = gameReviewStore(pool.db);
        const { id, updatedAt } = (await review(MEMBER.userId))[0]!;
        const report = (
          actor: { userId: string },
          slug = "review-alpha",
          reason = "abuse" as const,
        ) => store.report(actor.userId, slug, id, reason);
        expect(await report(SUBJECT)).toBe(false);
        await store.setStatus(id, updatedAt, "visible", MODERATOR.userId);
        const [read] = await pool.db.select().from(gameReviews).where(eq(gameReviews.id, id));
        expect([await report(MEMBER), await report(SUBJECT, "review-beta")]).toEqual([
          false,
          false,
        ]);
        for (const actor of [SUBJECT, MODERATOR, OUTSIDER]) expect(await report(actor)).toBe(true);
        expect(await report(SUBJECT, "review-alpha", "spam" as never)).toBe(true);
        expect(
          await pool.db.select({ reason: gameReviewReports.reason }).from(gameReviewReports),
        ).toEqual([{ reason: "abuse" }, { reason: "abuse" }, { reason: "abuse" }]);
        const [row] = await pool.db.select().from(gameReviews).where(eq(gameReviews.id, id));
        expect(row!.status).toBe("visible");
        expect(await store.setStatus(id, read!.updatedAt, "visible", MODERATOR.userId)).toBe(false);
        expect(await store.setStatus(id, new Date(0), "hidden", MODERATOR.userId)).toBe(false);
        expect(await pool.db.$count(gameReviewReports)).toBe(3);
        let release!: () => void;
        let locked!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        const holding = new Promise<void>((resolve) => (locked = resolve));
        const hide = pool.db.transaction(async (tx) => {
          await gameReviewStore(tx as never).setStatus(
            id,
            row!.updatedAt,
            "hidden",
            MODERATOR.userId,
          );
          locked();
          await held;
        });
        await holding;
        expect(await report(OUTSIDER)).toBe(false);
        release();
        await hide;
        expect(await pool.db.$count(gameReviewReports)).toBe(0);
      });

      it("waits for a legacy session's first edition save before establishing the start", async () => {
        const start = readFileSync(
          new URL("../docs/operations/account-retention-start.sql", import.meta.url),
          "utf8",
        );
        await pruneClient`insert into web_sessions (token_hash, user_id, username, member, expires_at)
          values ('legacy', ${MEMBER.userId}, 'Synthetic', true, now() + interval '1 hour')`;
        await pruneClient.unsafe(start);
        expect(await pool.db.$count(accountRetentionStart)).toBe(0);
        const saved = await accountGameLists(pool.db).saveEdition(MEMBER.userId, GAME, {
          store: "steam",
          productId: "41",
          region: "us",
          edition: "Standard",
          platform: "PC",
          state: "missing",
          price: null,
          checkedAt: null,
        });
        expect(saved).toBe(true);
        await pruneClient.unsafe(start);
        expect(await pool.db.$count(accountRetention)).toBe(0);
        await pruneClient`update web_sessions set created_at = now() - interval '25 hours' where token_hash = 'legacy'`;
        await pruneClient.unsafe(start);
        await pruneClient.unsafe(start);
        expect(await pgPruneStores(pruneClient).sessions.sweepExpired(new Date())).toBe(1);
        expect(
          await pruneClient`select 1 from account_retention r cross join account_retention_start t
          where r.user_id = ${MEMBER.userId} and r.protected_at = t.started_at`,
        ).toHaveLength(1);
      });

      it("starts inactivity once, after all issuers are ready, and fails closed on gaps", async () => {
        const start = readFileSync(
          new URL("../docs/operations/account-retention-start.sql", import.meta.url),
          "utf8",
        );
        const stores = pgPruneStores(pruneClient, { accountRetention: true });
        const anniversary = Date.parse("2024-06-01T00:00:00Z");
        const prune = (offset: number) => pruneModelTables(stores, new Date(anniversary + offset));
        const none = { memberGameLists: 0, memberAlertEmails: 0 };
        const old = new Date("2020-01-01Z");
        await pool.db.insert(memberGameEditions).values({
          memberId: MEMBER.userId,
          igdbId: GAME,
          store: "steam",
          productId: "1",
          region: "us",
          addedAt: old,
        });
        await pool.db.insert(memberGameLists).values({
          memberId: SUBJECT.userId,
          igdbId: GAME,
          list: "wishlist",
          addedAt: old,
        });
        await seedAlertEmails(pruneClient, {
          confirmed: [{ memberId: SUBJECT.userId, confirmedAt: old, expiresAt: old }],
          unconfirmed: [{ memberId: MEMBER.userId, expiresAt: "2100-01-01" }],
        });
        await pool.db.insert(accountRetention).values({ userId: SUBJECT.userId, protectedAt: old });
        await expect(prune(1)).resolves.toMatchObject(none);
        await pruneClient`alter table account_retention_start alter column started_at
          set default '2023-06-01 00:00:00Z'`;
        await expect(
          pruneClient.begin(async (tx) => {
            await tx.unsafe(start);
            throw new Error("interrupted");
          }),
        ).rejects.toThrow("interrupted");
        expect(await pool.db.$count(accountRetentionStart)).toBe(0);
        expect(await pool.db.$count(accountRetention)).toBe(1);
        await pruneClient.unsafe(start);
        await pruneClient`alter table account_retention_start alter column started_at
          set default statement_timestamp()`;
        await pruneClient.unsafe(start);
        expect(await pool.db.$count(accountRetention)).toBe(2);
        await expect(prune(-1)).resolves.toMatchObject(none);
        await expect(prune(0)).resolves.toMatchObject(none);
        await pool.db.delete(accountRetention).where(eq(accountRetention.userId, SUBJECT.userId));
        await expect(prune(1)).resolves.toMatchObject({ memberGameLists: 1, memberAlertEmails: 0 });
        expect(await pool.db.$count(memberGameEditions)).toBe(0);
        expect(await pool.db.$count(memberGameLists)).toBe(1);
        await pool.db.update(accountRetentionStart).set({ interruptedAt: new Date() });
        await pool.db.insert(accountRetention).values({ userId: SUBJECT.userId, protectedAt: old });
        await pruneClient.unsafe(start);
        await expect(prune(1)).resolves.toMatchObject(none);
        expect(await pool.db.$count(memberAlertEmails)).toBe(2);
      });

      it("keeps older editions through the verified start's twelve-month anniversary", async () => {
        const old = new Date("2020-01-01T00:00:00Z");
        const startedAt = new Date("2023-06-01T00:00:00Z");
        const anniversary = Date.parse("2024-06-01T00:00:00Z");
        const edition = {
          igdbId: GAME,
          store: "steam",
          productId: "41",
          region: "us",
          edition: "Standard",
          platform: "PC",
          addedAt: old,
        };
        const protectedEdition = { ...edition, memberId: SUBJECT.userId };
        await pool.db
          .insert(memberGameEditions)
          .values([{ ...edition, memberId: MEMBER.userId }, protectedEdition]);
        await pool.db.insert(accountRetentionStart).values({ startedAt });
        await pool.db.insert(accountRetention).values([
          { userId: MEMBER.userId, protectedAt: old },
          { userId: SUBJECT.userId, protectedAt: new Date("2024-05-01T00:00:00Z") },
        ]);
        const stores = pgPruneStores(pruneClient, { accountRetention: true });
        const prune = (offset: number) => pruneModelTables(stores, new Date(anniversary + offset));
        for (const offset of [-1, 0]) {
          await expect(prune(offset)).resolves.toMatchObject({ memberGameLists: 0 });
          expect(await pool.db.$count(memberGameEditions)).toBe(2);
        }
        await expect(prune(1)).resolves.toMatchObject({ memberGameLists: 1 });
        await expect(prune(1)).resolves.toMatchObject({ memberGameLists: 0 });
        expect(await pool.db.select().from(memberGameEditions)).toEqual([protectedEdition]);
      });

      it("prunes inactive wishlists, editions and stale alerts after twelve UTC calendar months", async () => {
        const now = new Date("2024-02-29T04:00:00Z");
        const edge = new Date("2023-02-28T04:00:00Z");
        const old = new Date(edge.getTime() - 1);
        const alert = {
          alertBelowCents: 1500,
          alertEmail: true,
          alertDiscord: true,
          alertSetAt: old,
          alertAddedAt: new Date(0),
        };
        const row = { igdbId: GAME, addedAt: new Date(0), list: "wishlist" as const };
        // An older Worker ended this alert and left its copied list date.
        const leftover = {
          ...row,
          igdbId: OTHER_GAME,
          list: "ignored",
          alertAddedAt: new Date(0),
        } as const;
        const staleRoster = "100000000000000105";
        await pool.db.insert(users).values({ id: staleRoster, username: "stale-roster" });
        await pool.db.insert(accountRetentionStart).values({ startedAt: old });
        await pool.db.insert(accountRetention).values([
          { userId: MEMBER.userId, protectedAt: old },
          { userId: MODERATOR.userId, protectedAt: edge },
          { userId: SUBJECT.userId, protectedAt: now },
          { userId: OUTSIDER.userId, protectedAt: old },
          { userId: staleRoster, protectedAt: old },
        ]);
        await pruneClient`insert into web_sessions (token_hash, user_id, username, member, created_at, expires_at)
          values ('retention-fixture', ${staleRoster}, 'stale-roster', true, ${now},
            ${new Date(now.getTime() + 60_000)})`;
        await pool.db.insert(memberGameLists).values([
          { ...row, ...alert, memberId: MEMBER.userId },
          { ...row, ...alert, memberId: MODERATOR.userId },
          { ...row, ...alert, memberId: SUBJECT.userId },
          { ...row, ...alert, list: "ignored", memberId: OUTSIDER.userId },
          { ...leftover, memberId: OUTSIDER.userId },
          { ...row, ...alert, memberId: staleRoster },
        ]);
        const edition = {
          igdbId: OTHER_GAME,
          store: "steam",
          productId: "41",
          region: "us",
          addedAt: old,
        };
        const protectedOwners = [MODERATOR.userId, SUBJECT.userId, staleRoster];
        await pool.db
          .insert(memberGameEditions)
          .values([
            { ...edition, memberId: MEMBER.userId },
            { ...edition, memberId: MEMBER.userId, region: "gb", addedAt: edge },
            ...protectedOwners.map((memberId) => ({ ...edition, memberId })),
          ]);
        expect(await pruneModelTables(pgPruneStores(pruneClient), now)).not.toHaveProperty(
          "memberGameLists",
        );
        expect(await pool.db.$count(memberGameLists)).toBe(6);
        expect(await pool.db.$count(memberGameEditions)).toBe(5);
        const confirmed = (memberId: string) => ({ memberId, confirmedAt: old, expiresAt: edge });
        await seedAlertEmails(pruneClient, {
          confirmed: [confirmed(MEMBER.userId), ...protectedOwners.map(confirmed)],
          unconfirmed: [{ memberId: OUTSIDER.userId, expiresAt: edge }],
        });
        const cleanupOff = pgPruneStores(pruneClient, {
          addressExpiry: async () => ({ ...granted, stopped: true }),
        });
        await expect(pruneModelTables(cleanupOff, now)).resolves.toMatchObject({
          memberAlertEmails: 0,
        });
        const stores = pgPruneStores(pruneClient, {
          accountRetention: true,
          addressExpiry: async () => granted,
        });
        await expect(pruneModelTables(stores, now)).resolves.toMatchObject({
          memberGameLists: 4,
          memberAlertEmails: 2,
        });
        const editions = await pool.db.select().from(memberGameEditions);
        expect(editions).toHaveLength(4);
        expect(editions).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ memberId: MEMBER.userId, region: "gb" }),
            ...protectedOwners.map((memberId) =>
              expect.objectContaining({ memberId, region: "us" }),
            ),
          ]),
        );
        const addresses = await pool.db
          .select({ memberId: memberAlertEmails.memberId })
          .from(memberAlertEmails);
        expect(addresses.map(({ memberId }) => memberId).sort()).toEqual(
          [MODERATOR.userId, SUBJECT.userId, staleRoster].sort(),
        );
        const kept = await pool.db.select().from(memberGameLists).orderBy(memberGameLists.memberId);
        expect(kept).toHaveLength(5);
        const forgotten = kept.filter((r) => r.memberId === OUTSIDER.userId);
        expect(forgotten.map((r) => r.alertAddedAt)).toEqual([null, null]);
        expect(kept).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ memberId: MODERATOR.userId, ...alert }),
            expect.objectContaining({ memberId: SUBJECT.userId, ...alert }),
            expect.objectContaining({ memberId: staleRoster, ...alert }),
            expect.objectContaining({
              memberId: OUTSIDER.userId,
              list: "ignored",
              alertBelowCents: null,
              alertSetAt: null,
              alertEmail: false,
              alertDiscord: false,
            }),
          ]),
        );
        await expect(pruneModelTables(stores, now)).resolves.toMatchObject({ memberGameLists: 0 });

        await pool.db.update(accountRetention).set({ protectedAt: new Date() });
        await expect(stores.memberGameLists!.pruneOlderThan(new Date("2100-01-01"))).resolves.toBe(
          0,
        );
        await pruneClient`delete from web_sessions where token_hash = 'retention-fixture'`;
      });

      it("rolls back a blocked edition prune within the login budget and retries cleanly", async () => {
        const old = new Date("2020-01-01Z");
        await pool.db.insert(accountRetentionStart).values({ startedAt: old });
        await pool.db.insert(accountRetention).values([
          { userId: MEMBER.userId, protectedAt: old },
          { userId: SUBJECT.userId, protectedAt: old },
        ]);
        await pool.db.insert(memberGameLists).values({
          memberId: SUBJECT.userId,
          igdbId: GAME,
          list: "wishlist",
          addedAt: old,
        });
        await pruneClient`insert into member_game_editions
          (member_id, igdb_id, store, product_id, region, added_at)
          values (${MEMBER.userId}, ${GAME}, 'steam', '1', 'us', ${old})`;
        const store = pgPruneStores(pruneClient, { accountRetention: true }).memberGameLists!;
        const prune = () => store.pruneOlderThan(new Date("2023-01-01Z"));
        await pool.client.begin(async (tx) => {
          await tx`select 1 from member_game_editions for update`;
          await expect(prune()).rejects.toMatchObject({ code: "55P03" });
          expect(await pool.db.$count(memberGameLists)).toBe(1);
        });
        await pool.db
          .update(accountRetention)
          .set({ protectedAt: new Date() })
          .where(eq(accountRetention.userId, SUBJECT.userId));
        expect(await prune()).toBe(1);
        expect(await pool.db.$count(memberGameEditions)).toBe(0);
        expect(await pool.db.$count(memberGameLists)).toBe(1);
        expect(await prune()).toBe(0);
      });

      it("shares the batch limit with saved editions even for a member without a wishlist", async () => {
        const cutoff = new Date("2023-02-28T04:00:00Z");
        const old = new Date(cutoff.getTime() - 1);
        await pool.db.insert(accountRetentionStart).values({ startedAt: old });
        await pool.db.insert(accountRetention).values([
          { userId: MEMBER.userId, protectedAt: old },
          { userId: SUBJECT.userId, protectedAt: old },
        ]);
        await pool.db.insert(memberGameLists).values({
          memberId: SUBJECT.userId,
          igdbId: GAME,
          list: "wishlist",
          addedAt: old,
        });
        await pruneClient`insert into member_game_editions
          (member_id, igdb_id, store, product_id, region, added_at)
          select ${MEMBER.userId}, ${GAME}, 'steam', n::text, 'us', ${old}
          from generate_series(1, ${PRUNE_DELETE_BATCH_SIZE}::int) as n`;
        const store = pgPruneStores(pruneClient, { accountRetention: true }).memberGameLists;
        if (!store) throw new Error("Missing account retention store");
        expect(await store.pruneOlderThan(cutoff)).toBe(PRUNE_DELETE_BATCH_SIZE);
        expect(await pool.db.$count(memberGameLists)).toBe(0);
        expect(await pool.db.$count(memberGameEditions)).toBe(1);
        expect(await store.pruneOlderThan(cutoff)).toBe(1);
        expect(await pool.db.$count(memberGameEditions)).toBe(0);
        expect(await store.pruneOlderThan(cutoff)).toBe(0);
      });

      const granted: AddressExpiryDecisions = {
        stopped: false,
        firstRun: "granted",
        recurringGranted: false,
      };
      // The prune compares expiry with the database clock, so ages are measured on it too.
      const databaseNow = async () => {
        const [row] = await pruneClient`
          select floor(extract(epoch from clock_timestamp()) * 1000)::float8 as ms`;
        return Number(row!.ms);
      };

      describe.each([true, false])("with account retention %s", (accountRetention) => {
        it.each<[string, unknown, boolean]>([
          ["without a decision reader", undefined, false],
          ["before the first grant", { ...granted, firstRun: "not-granted" }, false],
          ["under the first grant", granted, true],
          [
            "under a first grant with no recurring decision",
            { stopped: false, firstRun: "granted" },
            false,
          ],
          [
            "under a first grant with a null recurring decision",
            { ...granted, recurringGranted: null },
            false,
          ],
          [
            "under a first grant with a text recurring decision",
            { ...granted, recurringGranted: "false" },
            false,
          ],
          [
            "under a first grant with a numeric recurring decision",
            { ...granted, recurringGranted: 0 },
            false,
          ],
          [
            "under a first grant that also claims the recurring grant",
            { ...granted, recurringGranted: true },
            false,
          ],
          ["under a stopped first grant", { ...granted, stopped: true }, false],
          ["after the verified first run", { ...granted, firstRun: "verified" }, false],
          [
            "under the recurring grant",
            { stopped: false, firstRun: "verified", recurringGranted: true },
            true,
          ],
          [
            "under a text recurring grant",
            { stopped: false, firstRun: "verified", recurringGranted: "true" },
            false,
          ],
          [
            "under a stopped recurring grant",
            { stopped: true, firstRun: "verified", recurringGranted: true },
            false,
          ],
          [
            "under a recurring grant without a first run",
            { stopped: false, firstRun: "not-granted", recurringGranted: true },
            false,
          ],
        ])("expires unconfirmed addresses only when granted: %s", async (_, decisions, deletes) => {
          const now = await databaseNow();
          const aged = (memberId: string, hours: number) => ({
            memberId,
            expiresAt: new Date(now + (168 - hours) * 3_600_000),
          });
          await seedAlertEmails(pruneClient, {
            confirmed: [{ ...aged(OUTSIDER.userId, 720), confirmedAt: new Date(now) }],
            unconfirmed: [
              aged(MEMBER.userId, 167),
              aged(MODERATOR.userId, 168),
              aged(SUBJECT.userId, 169),
            ],
          });
          const stores = pgPruneStores(pruneClient, {
            accountRetention,
            ...(decisions !== undefined && {
              addressExpiry: async () => decisions as AddressExpiryDecisions,
            }),
          });
          const { memberAlertEmails: deleted = 0 } = await pruneModelTables(
            stores,
            new Date("2100-01-01"),
          );
          expect(deleted).toBe(deletes ? 2 : 0);
          const kept = await pool.db
            .select({ memberId: memberAlertEmails.memberId })
            .from(memberAlertEmails);
          expect(kept.map(({ memberId }) => memberId).sort()).toEqual(
            [
              MEMBER.userId,
              OUTSIDER.userId,
              ...(deletes ? [] : [MODERATOR.userId, SUBJECT.userId]),
            ].sort(),
          );
        });
      });

      it("offers withdrawal after retention keeps an expired address with the relay unbound", async ({
        onTestFinished,
      }) => {
        const memberId = MEMBER.userId;
        const expiresAt = new Date(0);
        await seedAlertEmails(pruneClient, {
          confirmed: [{ memberId: SUBJECT.userId, confirmedAt: new Date(), expiresAt }],
          unconfirmed: [{ memberId, expiresAt }],
        });
        await pruneModelTables(pgPruneStores(pruneClient, { accountRetention: true }), new Date());
        const flags = {
          ...env,
          ADMIN_DB: pool.db,
          ACCOUNT_GAME_LISTS_ENABLED: "true",
          ACCOUNT_GAME_RETENTION_ENABLED: "true",
          ACCOUNT_PRICE_ALERTS_ENABLED: "true",
          IGDB_GAMES_ENABLED: "true",
          STEAM_LINKING_ENABLED: "true",
        };
        const view = await createKitSsrRenderer("web/src/lib/AccountGameLists.svelte");
        onTestFinished(view.cleanup);
        const profile = async () => {
          const games = await ownerGamesFor(flags, memberId, new URL("/profile", env.APP_URL));
          return view.renderPage({}, games!);
        };
        const html = await profile();
        expect(html).toContain("Turn off email price alerts");
        expect(html).toContain('name="email" value="off"');
        expect(html).not.toContain("Waiting for email confirmation");
        expect(html).not.toContain('type="email"');
        expect(html).not.toContain(`${memberId}@example.test`);
        expect(await alertEmailStore(pool.db).stop({ memberId })).toBe(true);
        expect(await profile()).not.toContain("Turn off email price alerts");
      });

      it("rereads the address decisions before every batch and keeps the rest on a stop", async () => {
        await pruneClient`insert into users (id, username)
          select 'backlog-' || n, 'backlog' from generate_series(0, ${PRUNE_DELETE_BATCH_SIZE}::int) n`;
        const expiresAt = new Date(await databaseNow());
        const backlog = (n: number) => ({ memberId: `backlog-${n}`, expiresAt });
        await seedAlertEmails(pruneClient, {
          confirmed: [{ memberId: MEMBER.userId, confirmedAt: expiresAt, expiresAt }],
          unconfirmed: [
            backlog(0),
            ...Array.from({ length: PRUNE_DELETE_BATCH_SIZE }, (_, n) => backlog(n + 1)),
          ],
        });
        let stopped = false;
        const { memberAlertEmails: store } = pgPruneStores(pruneClient, {
          addressExpiry: async () => ({ ...granted, stopped }),
        });
        if (!store) throw new Error("Missing address store");
        expect(await store.pruneOlderThan(new Date())).toBe(PRUNE_DELETE_BATCH_SIZE);
        stopped = true;
        expect(await store.pruneOlderThan(new Date())).toBe(0);
        const kept = await pool.db.select().from(memberAlertEmails);
        expect(kept.map(({ confirmedAt }) => confirmedAt !== null).sort()).toEqual([false, true]);
      });

      it("only prunes expired hidden reviews, reports and review decisions with the flag on", async () => {
        const now = new Date("2024-02-29T04:00:00Z");
        const edge = new Date("2021-02-28T04:00:00Z");
        const old = new Date(edge.getTime() - 1);
        const [expired] = await review(MEMBER.userId, { status: "hidden", updatedAt: old });
        const [atCutoff] = await review(MODERATOR.userId, { status: "hidden", updatedAt: edge });
        const [visible] = await review(SUBJECT.userId, { status: "visible", updatedAt: old });
        const [pending] = await review(OUTSIDER.userId, { updatedAt: old });
        await pool.db.insert(gameReviewReports).values([
          { reviewId: visible!.id, reporterId: MEMBER.userId, reason: "spam", createdAt: old },
          { reviewId: visible!.id, reporterId: OUTSIDER.userId, reason: "spam", createdAt: edge },
          { reviewId: expired!.id, reporterId: SUBJECT.userId, reason: "spam", createdAt: now },
        ]);
        await pool.db.insert(activityLog).values([
          { description: "admin.game-reviews.decide", createdAt: old },
          { description: "admin.game-reviews.decide", createdAt: edge },
          { description: "admin.other", createdAt: old },
        ]);
        expect(
          await pool.client`SELECT
          has_table_privilege('two_web_app', 'activity_log', 'DELETE') AS direct_delete,
          has_function_privilege(
            'two_web_app', 'prune_game_review_decisions(timestamptz)', 'EXECUTE'
          ) AS review_prune`,
        ).toEqual([{ direct_delete: false, review_prune: true }]);
        const prune = (enabled?: boolean) =>
          pruneModelTables(pgPruneStores(pruneClient, { reviewRetention: enabled }), now);
        expect(await prune()).not.toHaveProperty("hiddenReviews");
        expect(await pool.db.$count(gameReviews)).toBe(4);
        expect(await pool.db.$count(gameReviewReports)).toBe(3);
        expect(await pool.db.$count(activityLog)).toBe(3);
        await expect(prune(true)).resolves.toMatchObject({
          hiddenReviews: 1,
          undecidedReviewReports: 1,
          reviewDecisions: 1,
        });
        expect((await pool.db.select().from(gameReviews)).map((row) => row.id).sort()).toEqual(
          [atCutoff!.id, visible!.id, pending!.id].sort(),
        );
        expect(await pool.db.select().from(gameReviewReports)).toMatchObject([
          { reviewId: visible!.id, reporterId: OUTSIDER.userId, createdAt: edge },
        ]);
        expect(await pool.db.select().from(activityLog).orderBy(activityLog.id)).toMatchObject([
          { description: "admin.game-reviews.decide", createdAt: edge },
          { description: "admin.other", createdAt: old },
        ]);
        await expect(prune(true)).resolves.toMatchObject({
          hiddenReviews: 0,
          undecidedReviewReports: 0,
          reviewDecisions: 0,
        });
      });

      it("keeps recent reviews, reports and decisions when the worker clock runs ahead", async () => {
        await review(MEMBER.userId, { status: "hidden" });
        const [visible] = await review(SUBJECT.userId, { status: "visible" });
        await pool.db
          .insert(gameReviewReports)
          .values({ reviewId: visible!.id, reporterId: MEMBER.userId, reason: "spam" });
        await pool.db.insert(activityLog).values({ description: "admin.game-reviews.decide" });

        const ahead = new Date();
        ahead.setUTCFullYear(ahead.getUTCFullYear() + 4);
        const stores = pgPruneStores(pruneClient, { reviewRetention: true }).reviewRetention!;
        await expect(stores.hiddenReviews.pruneOlderThan(ahead)).resolves.toBe(0);
        await expect(stores.undecidedReviewReports.pruneOlderThan(ahead)).resolves.toBe(0);
        const decisionPrune = await pruneClient.begin(async (tx) => {
          await tx`grant usage on schema ${tx(pool.schemaName)} to two_web_app`;
          await tx`set local role two_web_app`;
          return await tx`select prune_game_review_decisions(${ahead}::timestamptz) as count`;
        });
        expect(decisionPrune).toEqual([{ count: 0 }]);
        expect(await pool.db.$count(gameReviews)).toBe(2);
        expect(await pool.db.$count(gameReviewReports)).toBe(1);
        expect(await pool.db.$count(activityLog)).toBe(1);
      });

      it("saves own reviews of published games as pending under a new revision", async () => {
        const store = gameReviewStore(pool.db);
        const save = (slug: string, rating: number) =>
          store.save(MEMBER.userId, slug, { rating, body: rating > 3 ? "Ok" : null });
        const at = (ms: string) => new Date(`2030-01-01T00:00:00.${ms}Z`);
        expect(await save("review-beta", 5)).toBe(false);
        expect(await save("review-alpha", 5)).toBe(true);
        const tick = sql`'2030-01-01 00:00:00.1231+00'::timestamptz`;
        const set = { status: "visible" as const, updatedAt: tick };
        const { id } = (await pool.db.update(gameReviews).set(set).returning())[0]!;
        expect(await save("review-alpha", 2)).toBe(true);
        expect(await store.setStatus(id, at("123"), "visible", MODERATOR.userId)).toBe(false);
        expect(await pool.db.select().from(gameReviews)).toMatchObject([
          { id, rating: 2, body: null, status: "pending", updatedAt: at("124") },
        ]);
        const own = { id, rating: 2, body: null, status: "pending" };
        expect(await store.ownReview(MEMBER.userId, "review-alpha")).toEqual(own);
        expect(await store.ownReview(SUBJECT.userId, "review-alpha")).toBeNull();
        expect(await store.remove(SUBJECT.userId, "review-alpha")).toBe(false);
        expect(await store.remove(MEMBER.userId, "review-alpha")).toBe(true);
        expect(await pool.db.$count(gameReviews)).toBe(0);
      });

      it("serves moderators an audited queue and audits decisions on the read revision", async () => {
        const sessions = createMemorySessionStore();
        const THROTTLE_STORE = vi.fn(async () => null);
        const flags = { GAME_REVIEWS_ENABLED: "true", IGDB_GAMES_ENABLED: "true" };
        const bindings = {
          ...env,
          ...flags,
          ADMIN_DB: pool.db,
          SESSION_STORE: sessions,
          THROTTLE_STORE,
        };
        const cookie = await cookieFor(sessions, MODERATOR);
        const call = (path = "", init: RequestInit = {}) =>
          fetchKitGameReviewQueue(
            new Request(`${env.APP_URL}/admin/game-reviews${path}`, {
              ...init,
              headers: { cookie, origin: env.APP_URL, ...init.headers },
            }),
            bindings as never,
            "req-1",
          );
        const at = (ms: number) => new Date(Date.UTC(2030, 0, 1, 0, 0, 0, ms));
        const [pending] = await review(MEMBER.userId, { body: "Pending text", updatedAt: at(1) });
        const [shown] = await review(SUBJECT.userId, { status: "visible", updatedAt: at(2) });
        await review(OUTSIDER.userId, { status: "hidden" });
        await review(MODERATOR.userId, { status: "visible" });
        await pool.db.insert(gameReviewReports).values(
          [OUTSIDER, MEMBER].map(({ userId }) => ({
            reviewId: shown!.id,
            reporterId: userId,
            reason: "spam" as const,
          })),
        );
        const read = await call();
        expect(read.headers.get("cache-control")).toBe("private, no-store");
        const game = { slug: "review-alpha", name: "Alpha" };
        const queued = (
          { id, rating, body, status, updatedAt }: typeof gameReviews.$inferSelect,
          reports = {},
        ) => {
          return { id, rating, body, status, game, revision: updatedAt.toISOString(), reports };
        };
        expect(await read.json()).toEqual({
          reviews: [queued(pending!), queued(shown!, { spam: 2 })],
        });
        const [access] = await pool.db.select().from(memberDataAccessLogs);
        expect(access!.viewerDiscordId).toBe(MODERATOR.userId);
        expect(new Set(access!.subjectUserIds)).toEqual(
          new Set([MEMBER.userId, SUBJECT.userId, OUTSIDER.userId]),
        );

        const decide = (body: unknown, type = "application/json") =>
          call(`/${shown!.id}`, {
            method: "POST",
            headers: { "content-type": type },
            body: typeof body === "string" ? body : JSON.stringify(body),
          });
        const hide = { status: "hidden", revision: at(2).toISOString() };
        expect((await decide(hide, "text/plain")).status).toBe(415);
        expect((await decide({ ...hide, status: "pending" })).status).toBe(400);
        expect((await decide({ ...hide, revision: "2030-01-01" })).status).toBe(400);
        expect((await decide({ ...hide, revision: "-010000-01-01T00:00:00.000Z" })).status).toBe(
          400,
        );
        expect((await decide(JSON.stringify(hide).padEnd(1_025))).status).toBe(413);
        expect(THROTTLE_STORE).not.toHaveBeenCalled();
        expect((await decide({ ...hide, revision: at(1).toISOString() })).status).toBe(409);
        expect((await decide(hide)).status).toBe(204);
        expect((await decide(hide)).status).toBe(409);
        expect(await pool.db.$count(gameReviewReports)).toBe(0);
        const audits = await pool.db
          .select()
          .from(activityLog)
          .where(eq(activityLog.subjectId, shown!.id));
        expect(
          audits.map(({ description, causerId, properties }) => [
            description,
            causerId,
            properties,
          ]),
        ).toEqual([
          [
            "admin.game-reviews.decide",
            MODERATOR.userId,
            { status: { before: "visible", after: "hidden" }, reports: { before: 2, after: 0 } },
          ],
        ]);
        const after = (await (await call()).json()) as { reviews: { id: string }[] };
        expect(after.reviews.map(({ id }) => id)).toEqual([pending!.id]);
      });
    });
  },
);
