import { randomInt } from "node:crypto";

// Rows left after one daily pass. Only overdue unconfirmed addresses go. The
// overdue members are plain, with saves, and signed in.
const LEFT = { overdue: 0, waiting: 1, confirmed: 1, game: 3, edition: 2, session: 1 };

// No start is the state before recording, running is after it, and interrupted
// is what the rollback guide leaves behind. Expiry must not depend on any.
const STARTS = {
  none: "",
  running: "insert into account_retention_start (started_at) values ('2020-01-01');",
  interrupted:
    "insert into account_retention_start (started_at, interrupted_at) values ('2020-01-01', now());",
};

export const EXPECTED = { none: LEFT, running: LEFT, interrupted: LEFT };

// Runs one daily pass of a Jobs Worker per state, with its own settings, on
// synthetic members in new databases beside the disposable one.
export async function dailyPasses(worker, databaseUrl, settings) {
  const passes = {};
  for (const [state, start] of Object.entries(STARTS))
    passes[state] = await dailyPass(worker, databaseUrl, settings, start);
  return passes;
}

async function dailyPass(worker, databaseUrl, settings, start) {
  const [{ testDatabaseUrl }, { drizzle }, { migrate }, { default: postgres }] = await Promise.all([
    import("../test/helpers/member-data-db.ts"),
    import("drizzle-orm/postgres-js"),
    import("drizzle-orm/postgres-js/migrator"),
    import("postgres"),
  ]);
  const url = testDatabaseUrl(databaseUrl);
  const options = { max: 1, onnotice: () => {}, password: () => url.password };
  const admin = postgres(url.href, options);
  const name = `two_web_next_tog${Date.now()}${randomInt(1e6)}`;
  await admin.unsafe(`create database ${name}`);
  url.pathname = `/${name}`;
  const sql = postgres(url.href, options);
  try {
    await migrate(drizzle(sql), { migrationsFolder: "drizzle" });
    // The first member would lose everything if cleanup ran.
    await sql.unsafe(`
      insert into users (id, username, updated_at) values
        ('100000000000000501', 'synthetic', '2020-01-01'),
        ('100000000000000502', 'synthetic', now()),
        ('100000000000000503', 'synthetic', now()),
        ('100000000000000504', 'synthetic', now()),
        ('100000000000000505', 'synthetic', now());
      insert into games (igdb_id, slug, name, allowlisted, fetched_at, stale_at)
        values (1, 's', 'S', true, now(), now() + interval '1 day');
      insert into member_game_lists (member_id, igdb_id, list, added_at) values
        ('100000000000000501', 1, 'wishlist', '2020-01-01'),
        ('100000000000000503', 1, 'wishlist', now()),
        ('100000000000000505', 1, 'wishlist', now());
      insert into member_game_editions (member_id, igdb_id, store, product_id, region, added_at) values
        ('100000000000000501', 1, 'steam', '41', 'us', '2020-01-01'),
        ('100000000000000503', 1, 'steam', '41', 'us', now());
      insert into web_sessions (token_hash, user_id, username, member, moderator, expires_at)
        values ('synthetic', '100000000000000504', 'synthetic', true, false, now() + interval '1 hour');
      insert into account_retention (user_id, protected_at) values ('100000000000000501', '2020-01-01')
        on conflict (user_id) do update set protected_at = excluded.protected_at;
      insert into member_alert_emails (member_id, address, confirmed_at, expires_at) values
        ('100000000000000501', 'confirmed@example.invalid', '2020-01-01', '2020-01-08'),
        ('100000000000000502', 'overdue@example.invalid', null, now()),
        ('100000000000000503', 'overdue@example.invalid', null, now()),
        ('100000000000000504', 'overdue@example.invalid', null, now()),
        ('100000000000000505', 'waiting@example.invalid', null, now() + interval '1 day');
      ${start}
    `);
    const background = [];
    await worker.scheduled(
      { cron: "0 0 * * *", scheduledTime: Date.now(), noRetry() {} },
      { ...settings, DATABASE_URL: url.href },
      { waitUntil: (work) => background.push(work), passThroughOnException() {} },
    );
    await Promise.all(background);
    const [left] = await sql`select
      (select count(*)::int from member_alert_emails where address like 'overdue@%') overdue,
      (select count(*)::int from member_alert_emails where address like 'waiting@%') waiting,
      (select count(*)::int from member_alert_emails where address like 'confirmed@%') confirmed,
      (select count(*)::int from member_game_lists) game,
      (select count(*)::int from member_game_editions) edition,
      (select count(*)::int from web_sessions) session`;
    return { ...left };
  } finally {
    await sql.end({ timeout: 1 });
    await admin.unsafe(`drop database ${name} with (force)`);
    await admin.end({ timeout: 1 });
  }
}
