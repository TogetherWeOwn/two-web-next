import { randomBytes } from "node:crypto";
import postgres from "postgres";
import { botFeed, feedRequest, GUILD } from "../../../test/fixtures/discord-live.ts";
import { testDatabaseUrl } from "../../../test/helpers/member-data-db.ts";
import { cookieFor } from "../../../test/helpers/member-data.ts";

export async function createBotHideDatabase(rawDatabaseUrl, guildId = GUILD) {
  const baseUrl = testDatabaseUrl(rawDatabaseUrl);
  const entropy = String(randomBytes(4).readUInt32BE(0)).padStart(10, "0");
  const dbName = `two_web_next_tog${Date.now()}${process.pid}${entropy}`;
  const adminUrl = new URL(baseUrl.href);
  adminUrl.pathname = "/postgres";
  const dbUrl = new URL(baseUrl.href);
  dbUrl.pathname = `/${dbName}`;
  const opts = {
    max: 1,
    port: Number(baseUrl.port || 5432),
    connect_timeout: 5,
    password: () => baseUrl.password,
    onnotice: () => {},
  };
  const admin = postgres(adminUrl.href, opts);
  let created = false;
  let sql;
  try {
    await admin.unsafe(`CREATE DATABASE "${dbName}"`);
    created = true;
    sql = postgres(dbUrl.href, opts);
    await sql.unsafe(`
      CREATE SCHEMA web_v1;
      CREATE TABLE web_v1.leaderboard_visibility (
        guild_id text NOT NULL,
        support_hides_confirmed boolean NOT NULL
      );
      CREATE TABLE web_v1.leaderboard_hidden_members (
        member_id text PRIMARY KEY
      );
      CREATE TABLE web_v1.leaderboard_hide_revision (
        hides_revision bigint NOT NULL
      );
    `);
    await sql`INSERT INTO web_v1.leaderboard_hide_revision VALUES (1)`;
    await sql`INSERT INTO web_v1.leaderboard_visibility VALUES (${guildId}, true)`;
    await sql.end({ timeout: 2 });
    sql = undefined;
    return {
      url: dbUrl.href,
      async dispose() {
        try {
          if (created) await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
        } finally {
          await admin.end({ timeout: 2 });
        }
      },
    };
  } catch (error) {
    try {
      await sql?.end({ timeout: 1 });
    } finally {
      try {
        if (created) await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      } finally {
        await admin.end({ timeout: 1 });
      }
    }
    throw error;
  }
}

/** Posts the whole picture after each change, like the real bot, and also every two seconds. */
export function startBot(origin) {
  let picture = botFeed({ guild_id: GUILD });
  let connected = true;
  const post = async () => {
    if (!connected) return;
    // The Worker is away during a restart. The next post repairs it.
    await fetch(feedRequest({ ...picture, seq: Date.now() }, { origin })).catch(() => {});
  };
  const heartbeat = setInterval(post, 2_000);
  return {
    async change(edit) {
      picture = structuredClone(picture);
      edit(picture);
      await post();
    },
    connect(value) {
      connected = value;
      return post();
    },
    stop: () => clearInterval(heartbeat),
  };
}

export async function signIn(open, sessions, actor) {
  const context = await open();
  const [name, value] = (await cookieFor(sessions, actor)).split(/=(.*)/s);
  await context.addCookies([
    { name, value, domain: "127.0.0.1", path: "/", secure: true, httpOnly: true },
  ]);
  return context.newPage();
}
