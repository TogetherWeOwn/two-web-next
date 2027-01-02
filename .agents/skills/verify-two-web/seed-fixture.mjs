import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { sql as drizzleSql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { events, rsvps } from "../../../src/db/admin-schema.ts";
import { adminSchema, schema } from "../../../src/db/index.ts";
import { profiles, users } from "../../../src/db/schema.ts";
import { createPostgresSessionStore } from "../../../src/sessions.ts";
import { withA1Identity } from "../../../test/helpers/a1-identity.ts";
import { clearAuditRows } from "../../../test/helpers/audit-rows.ts";
import { testDatabaseUrl } from "../../../test/helpers/member-data-db.ts";
import {
  cookieFor,
  env,
  EVENT_KEY,
  MEMBER,
  MODERATOR,
  OUTSIDER,
  SUBJECT,
} from "../../../test/helpers/member-data.ts";

export const FULL_EVENT_KEY = "01J00000000000000000000020";
export const CHESS_UPCOMING_COUNT = 21;
export const CHESS_PAST_COUNT = 2;

export const ACTORS = {
  guest: null,
  member: MEMBER,
  subject: SUBJECT,
  moderator: MODERATOR,
  outsider: OUTSIDER,
};

const FIXTURES_DIR = "test/fixtures/two";
const MIGRATIONS_DIR = fileURLToPath(new URL("../../../drizzle", import.meta.url));
const RUNTIME_ROLE_SQL = fileURLToPath(
  new URL("../../../ci/disposable-runtime-role.sql", import.meta.url),
);
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export function uniqueTestDatabaseName() {
  const entropy = String(randomBytes(4).readUInt32BE(0)).padStart(10, "0");
  return `two_web_next_tog${Date.now()}${process.pid}${entropy}`;
}

function dbClient(url, opts = {}) {
  return postgres(url.href, {
    max: opts.max ?? 2,
    port: Number(url.port || 5432),
    connect_timeout: 5,
    password: () => url.password,
    onnotice: () => {},
  });
}

function chessKey(seriesDigit, index) {
  return `01J0000000000000000${seriesDigit}00${String(index).padStart(4, "0")}`;
}

export async function loadRecordedGameData() {
  const examples = JSON.parse(await readFile(`${FIXTURES_DIR}/examples.json`, "utf8"));
  const games = examples.games.map((game, index) => ({ ...game, igdbId: index + 1 }));
  const { alert } = examples;
  const kestrel = games.find((game) => game.id === alert.gameId);
  const recorded = new Map(
    [
      ...(await readFile(`${FIXTURES_DIR}/a2-noon-prices.jsonl`, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
      ...JSON.parse(await readFile(`${FIXTURES_DIR}/price-alert-responses.json`, "utf8")),
    ].map(({ path, status, body }) => [path, { status, body }]),
  );

  function respond(url) {
    if (url.origin !== "https://gda.example.test") return undefined;
    const lookup = /^\/v1\/games\/external\/igdb\/(\d+)$/.exec(url.pathname)?.[1];
    const game = games.find(({ igdbId }) => String(igdbId) === lookup);
    if (game) {
      return Response.json({
        data: { ...game, external_ids: { igdb: [lookup] }, display: { name: game.name } },
      });
    }
    if (url.pathname === "/v1/prices/steam") {
      const items = (url.searchParams.get("ids") ?? "")
        .split(",")
        .filter(Boolean)
        .map((id) => recorded.get(`/v1/prices/steam/${id}?region=us`)?.body);
      return Response.json({ store: "steam", region: "us", items });
    }
    if (url.pathname.endsWith("/history")) return new Response(null, { status: 404 });
    const answer = recorded.get(`${url.pathname}${url.search}`);
    if (!answer) return undefined;
    const { status, body } = answer;
    return Response.json(body.data?.offers ? withA1Identity(body) : body, { status });
  }

  return { examples, games, alert, kestrel, respond };
}

async function createBotViews(sql) {
  await sql.unsafe(`
    CREATE SCHEMA IF NOT EXISTS web_v1;
    CREATE TABLE IF NOT EXISTS web_v1.leaderboard_visibility (
      guild_id text NOT NULL,
      support_hides_confirmed boolean NOT NULL
    );
    CREATE TABLE IF NOT EXISTS web_v1.leaderboard_hidden_members (
      member_id text PRIMARY KEY
    );
    CREATE TABLE IF NOT EXISTS web_v1.leaderboard_hide_revision (
      hides_revision bigint NOT NULL
    );
    CREATE TABLE IF NOT EXISTS web_v1.live_counts (
      human_member_count integer NOT NULL,
      online_count integer NOT NULL,
      counts_updated_at timestamptz NOT NULL
    );
    CREATE TABLE IF NOT EXISTS web_v1.rank_counts (
      rank_key text NOT NULL,
      rank_label text NOT NULL,
      member_count integer NOT NULL,
      rank_order integer NOT NULL
    );
    CREATE TABLE IF NOT EXISTS web_v1.members (
      member_id text PRIMARY KEY,
      joined_at timestamptz NOT NULL,
      tenure_days integer NOT NULL,
      rank_key text NOT NULL,
      is_current_member boolean NOT NULL
    );
    CREATE TABLE IF NOT EXISTS web_v1.member_milestones (
      member_id text NOT NULL,
      milestone text NOT NULL,
      occurred_at timestamptz NOT NULL,
      detail text
    );
    CREATE TABLE IF NOT EXISTS web_v1.member_voice_seeding (
      member_id text NOT NULL,
      season_id text NOT NULL,
      rooms_sparked_season integer NOT NULL,
      current_streak_days integer NOT NULL,
      is_founding_regular boolean NOT NULL
    );
    CREATE TABLE IF NOT EXISTS web_v1.voice_seeding_leaderboard (
      member_id text NOT NULL,
      season_id text NOT NULL,
      rooms_sparked integer NOT NULL
    );
  `);
}

export async function createVerificationDatabase(rawDatabaseUrl) {
  const baseUrl = testDatabaseUrl(rawDatabaseUrl);
  const dbName = uniqueTestDatabaseName();
  const adminUrl = new URL(baseUrl.href);
  adminUrl.pathname = "/postgres";
  const dbUrl = new URL(baseUrl.href);
  dbUrl.pathname = `/${dbName}`;

  const admin = dbClient(adminUrl, { max: 1 });
  let created = false;
  let sql;
  let sessionSql;
  try {
    const roles = await admin`SELECT 1 FROM pg_roles WHERE rolname = 'two_web_app'`;
    if (roles.length === 0) {
      await admin.unsafe(await readFile(RUNTIME_ROLE_SQL, "utf8"));
    }
    await admin.unsafe(`CREATE DATABASE "${dbName}"`);
    created = true;
    sql = dbClient(dbUrl, { max: 2 });
    sessionSql = dbClient(dbUrl, { max: 1 });
    const db = drizzle(sql, { schema: { ...schema, ...adminSchema } });
    await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
    await createBotViews(sql);
    const gameData = await loadRecordedGameData();
    const sessions = createPostgresSessionStore(sessionSql);

    const seedAll = async () => {
      await db.transaction(async (tx) => {
        await clearAuditRows(tx, ["member_data_access_logs", "activity_log"]);
        await tx.execute(
          drizzleSql.raw(`
            TRUNCATE TABLE
              rsvps,
              event_sync_attempts,
              events,
              profiles,
              join_attempts,
              event_search_logs,
              board_view_logs,
              web_session_grace,
              web_sessions,
              account_retention,
              web_oauth_journeys,
              web_throttle_hits,
              game_deals,
              games,
              users
            RESTART IDENTITY CASCADE
          `),
        );
        await tx.execute(drizzleSql`DELETE FROM web_v1.leaderboard_hidden_members`);
        await tx.execute(drizzleSql`DELETE FROM web_v1.leaderboard_visibility`);
        await tx.execute(drizzleSql`DELETE FROM web_v1.leaderboard_hide_revision`);
        await tx.execute(drizzleSql`DELETE FROM web_v1.live_counts`);
        await tx.execute(drizzleSql`DELETE FROM web_v1.rank_counts`);
        await tx.execute(drizzleSql`DELETE FROM web_v1.members`);
        await tx.execute(drizzleSql`DELETE FROM web_v1.member_milestones`);
        await tx.execute(drizzleSql`DELETE FROM web_v1.member_voice_seeding`);
        await tx.execute(drizzleSql`DELETE FROM web_v1.voice_seeding_leaderboard`);
        await tx.execute(drizzleSql`INSERT INTO web_v1.leaderboard_hide_revision VALUES (1)`);
        await tx.execute(
          drizzleSql`INSERT INTO web_v1.leaderboard_visibility VALUES (${env.DISCORD_GUILD_ID}, true)`,
        );
        await tx.execute(drizzleSql`INSERT INTO web_v1.live_counts VALUES (54, 21, now())`);
        await tx.execute(
          drizzleSql`INSERT INTO web_v1.rank_counts VALUES ('prospect', 'Prospect', 12, 1), ('member', 'Member', 42, 2)`,
        );
        await tx.execute(drizzleSql`
          INSERT INTO web_v1.members (member_id, joined_at, tenure_days, rank_key, is_current_member)
          VALUES
            (${SUBJECT.userId}, now() - interval '2 days', 2, 'member', true),
            (${MEMBER.userId}, now() - interval '30 days', 30, 'member', true),
            (${MODERATOR.userId}, now() - interval '60 days', 60, 'member', true)
        `);
        await tx.execute(drizzleSql`
          INSERT INTO web_v1.member_milestones (member_id, milestone, occurred_at, detail)
          VALUES (${SUBJECT.userId}, 'joined_clan', now() - interval '2 days', 'Joined Together We Own')
        `);
        await tx.execute(drizzleSql`
          INSERT INTO web_v1.member_voice_seeding (
            member_id, season_id, rooms_sparked_season, current_streak_days, is_founding_regular
          )
          VALUES
            (${SUBJECT.userId}, 'all', 2, 1, false),
            (${MEMBER.userId}, 'all', 4, 2, true)
        `);
        await tx.execute(drizzleSql`
          INSERT INTO web_v1.voice_seeding_leaderboard (member_id, season_id, rooms_sparked)
          VALUES
            (${SUBJECT.userId}, 'all', 2),
            (${MEMBER.userId}, 'all', 4)
        `);

        const now = Date.now();
        await tx.insert(users).values([
          {
            id: SUBJECT.userId,
            username: SUBJECT.username,
            member: true,
            avatar: "avatar_directoryprobe",
            createdAt: new Date(now - 2 * DAY_MS),
          },
          {
            id: MEMBER.userId,
            username: MEMBER.username,
            member: true,
            avatar: null,
            createdAt: new Date(now - 30 * DAY_MS),
          },
          {
            id: MODERATOR.userId,
            username: MODERATOR.username,
            member: true,
            avatar: null,
            createdAt: new Date(now - 60 * DAY_MS),
          },
          {
            id: OUTSIDER.userId,
            username: OUTSIDER.username,
            member: false,
            avatar: null,
            createdAt: new Date(now - 5 * DAY_MS),
          },
        ]);

        await tx.insert(profiles).values([
          {
            userId: SUBJECT.userId,
            bio: "Bio that must never reach a guest 7f3a",
            games: ["Zxq Game One", "Chess"],
            timezone: "Europe/London",
            leaderboardOptOut: false,
          },
          {
            userId: MEMBER.userId,
            bio: "Regular clan member",
            games: ["Chess", "Helldivers 2"],
            timezone: "UTC",
            leaderboardOptOut: false,
          },
          {
            userId: MODERATOR.userId,
            bio: "Community moderator",
            games: ["Chess"],
            timezone: "UTC",
            leaderboardOptOut: false,
          },
        ]);

        const eventRows = [
          {
            eventKey: EVENT_KEY,
            title: "Friday night games",
            game: "Helldivers 2",
            description: "Open squad night for members.",
            startsAt: new Date(now + 2 * DAY_MS),
            endsAt: new Date(now + 2 * DAY_MS + 2 * HOUR_MS),
            timezone: "UTC",
            location: "Voice Lobby 1",
            capacity: 10,
            status: "published",
            rsvpOpen: true,
          },
          {
            eventKey: FULL_EVENT_KEY,
            title: "Full raid night",
            game: "Helldivers 2",
            description: "One-seat raid to exercise the waitlist path.",
            startsAt: new Date(now + 3 * DAY_MS),
            endsAt: new Date(now + 3 * DAY_MS + 2 * HOUR_MS),
            timezone: "UTC",
            location: "Raid 1",
            capacity: 1,
            status: "published",
            rsvpOpen: true,
          },
        ];

        for (let i = 1; i <= CHESS_UPCOMING_COUNT; i++) {
          const starts = new Date(now + (3 + i) * DAY_MS);
          const ends = new Date(starts.getTime() + 2 * HOUR_MS);
          const hasBlade = i === 1 || i === CHESS_UPCOMING_COUNT;
          eventRows.push({
            eventKey: chessKey(1, i),
            title: hasBlade ? `Chess NEEDLE BLADE match ${i}` : `Chess NEEDLE round ${i}`,
            game: "Chess",
            description: hasBlade
              ? `Upcoming NEEDLE and BLADE session ${i} with full details for players.`
              : `Upcoming NEEDLE session ${i} with full details for players.`,
            startsAt: starts,
            endsAt: ends,
            timezone: "UTC",
            location: "Chess Board",
            capacity: 16,
            status: "published",
            rsvpOpen: true,
          });
        }

        for (let i = 1; i <= CHESS_PAST_COUNT; i++) {
          const starts = new Date(now - i * 10 * DAY_MS);
          const ends = new Date(starts.getTime() + 2 * HOUR_MS);
          eventRows.push({
            eventKey: chessKey(2, i),
            title: `Past Chess gathering ${i}`,
            game: "Chess",
            description: `Archived Chess gathering ${i}.`,
            startsAt: starts,
            endsAt: ends,
            timezone: "UTC",
            location: "Chess Archive",
            capacity: 16,
            status: "published",
            rsvpOpen: true,
          });
        }

        const insertedEvents = await tx
          .insert(events)
          .values(eventRows)
          .returning({ id: events.id, eventKey: events.eventKey });
        const byKey = new Map(insertedEvents.map((row) => [row.eventKey, row.id]));

        await tx.insert(rsvps).values([
          { eventId: byKey.get(EVENT_KEY), userId: SUBJECT.userId, status: "going" },
          { eventId: byKey.get(FULL_EVENT_KEY), userId: SUBJECT.userId, status: "going" },
          { eventId: byKey.get(chessKey(1, 1)), userId: SUBJECT.userId, status: "going" },
          { eventId: byKey.get(chessKey(1, 1)), userId: MEMBER.userId, status: "going" },
          { eventId: byKey.get(chessKey(1, 2)), userId: MEMBER.userId, status: "going" },
        ]);

        for (const { igdbId, slug, name } of gameData.games) {
          await tx.execute(drizzleSql`
            INSERT INTO games (igdb_id, slug, name, allowlisted, fetched_at, stale_at, steam_app_id)
            VALUES (
              ${igdbId},
              ${slug},
              ${name},
              true,
              now(),
              now() + interval '2 days',
              ${igdbId === gameData.kestrel.igdbId ? gameData.alert.productId : null}
            )
          `);
        }
        await tx.execute(
          drizzleSql`UPDATE store_affiliate_configs SET enabled = true WHERE store_key = 'steam'`,
        );
        await tx.execute(drizzleSql`
          INSERT INTO game_deals (
            igdb_id, store_key, offer_key, currency, price_minor,
            product_url, is_discounted, observed_at, valid_until
          )
          VALUES (
            ${gameData.kestrel.igdbId},
            'steam',
            ${gameData.alert.productId},
            'USD',
            ${gameData.alert.thresholdMinor},
            ${`https://store.steampowered.com/app/${gameData.alert.productId}/`},
            true,
            now(),
            now() + interval '1 hour'
          )
        `);
      });
    };

    await seedAll();

    async function mintCookie(actorName) {
      const actor = ACTORS[actorName];
      if (!actor) return null;
      return cookieFor(sessions, actor);
    }

    async function withEphemeralCookie(actorName, run) {
      const actor = ACTORS[actorName];
      if (!actor) return run(null);
      const priorSessions = await sessionSql`
        SELECT token_hash FROM web_sessions WHERE user_id = ${actor.userId}
      `;
      const priorRetention = await sessionSql`
        SELECT protected_at FROM account_retention WHERE user_id = ${actor.userId}
      `;
      const keep = new Set(priorSessions.map((row) => row.token_hash));
      const cookie = await cookieFor(sessions, actor);
      try {
        return await run(cookie);
      } finally {
        const afterSessions = await sessionSql`
          SELECT token_hash FROM web_sessions WHERE user_id = ${actor.userId}
        `;
        const added = afterSessions.map((row) => row.token_hash).filter((hash) => !keep.has(hash));
        if (added.length > 0) {
          await sessionSql`
            DELETE FROM web_session_grace
            WHERE predecessor_hash = ANY(${added}) OR successor_hash = ANY(${added})
          `;
          await sessionSql`
            DELETE FROM web_sessions WHERE token_hash = ANY(${added})
          `;
        }
        if (priorRetention.length === 0) {
          await sessionSql`DELETE FROM account_retention WHERE user_id = ${actor.userId}`;
        } else {
          await sessionSql`
            UPDATE account_retention
            SET protected_at = ${priorRetention[0].protected_at}
            WHERE user_id = ${actor.userId}
          `;
        }
      }
    }

    async function inspectTable(table) {
      switch (table) {
        case "rsvps":
          return sql`
            SELECT e.event_key, e.title, r.user_id, u.username, r.status
            FROM rsvps r
            JOIN events e ON e.id = r.event_id
            LEFT JOIN users u ON u.id = r.user_id
            ORDER BY e.event_key, r.user_id
          `;
        case "events":
          return sql`
            SELECT event_key, title, game, status, rsvp_open, capacity, starts_at, ends_at
            FROM events
            ORDER BY starts_at ASC, id ASC
          `;
        case "profiles":
          return sql`
            SELECT u.id, u.username, u.member, p.bio, p.games, p.timezone, p.leaderboard_opt_out
            FROM users u
            LEFT JOIN profiles p ON p.user_id = u.id
            ORDER BY u.id
          `;
        case "access-logs":
          return sql`
            SELECT viewer_discord_id, resource, action, route, subject_user_ids, subject_count
            FROM member_data_access_logs
            ORDER BY id DESC
            LIMIT 25
          `;
        case "activity-log":
          return sql`
            SELECT log_name, description, subject_type, subject_id, causer_id, event
            FROM activity_log
            ORDER BY id DESC
            LIMIT 25
          `;
        default:
          throw new Error(
            `Unknown table "${table}". Use: rsvps, events, profiles, access-logs, activity-log`,
          );
      }
    }

    let disposed = false;
    async function dispose() {
      if (disposed) return;
      disposed = true;
      try {
        await sessionSql?.end({ timeout: 2 });
      } finally {
        try {
          await sql?.end({ timeout: 2 });
        } finally {
          try {
            if (created) await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
          } finally {
            await admin.end({ timeout: 2 });
          }
        }
      }
    }

    return {
      dbName,
      dbUrl: dbUrl.href,
      respond: gameData.respond,
      mintCookie,
      withEphemeralCookie,
      reset: seedAll,
      inspectTable,
      dispose,
    };
  } catch (error) {
    try {
      await sessionSql?.end({ timeout: 1 });
    } finally {
      try {
        await sql?.end({ timeout: 1 });
      } finally {
        try {
          if (created) await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
        } finally {
          await admin.end({ timeout: 1 });
        }
      }
    }
    throw error;
  }
}
