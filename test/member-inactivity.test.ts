import type postgres from "postgres";
import { expect, it } from "vitest";
import type { JobsEnv } from "../src/env";
import { PRUNE_CRON } from "../src/jobs/constants";
import { AFTER_INACTIVITY } from "../src/jobs/retention";
import { handleScheduled } from "../src/jobs/worker";
import { seedAlertEmails } from "./helpers/alert-emails";
import { useEventReadFixture } from "./helpers/event-read-fixture";
import type { MemberDataFixture } from "./helpers/member-data-db";

type AccountTable = keyof typeof AFTER_INACTIVITY;
type Seed = (sql: postgres.Sql, member: string, at: string) => PromiseLike<unknown>;

const AWAY = "100000000000000401";
const AUTHOR = "100000000000000402";
// Everything about them is as old, but no sign-in date was recorded, so their saves must stay.
const UNDATED = "100000000000000403";
const LAST_SIGN_IN = "2020-01-01T00:00:00Z";

const SEEDS: Record<AccountTable, Seed> = {
  member_game_lists: (sql, member, at) =>
    sql`insert into member_game_lists (member_id, igdb_id, list, added_at)
      values (${member}, 1, 'wishlist', ${at})`,
  member_game_editions: (sql, member, at) =>
    sql`insert into member_game_editions (member_id, igdb_id, store, product_id, region, added_at)
      values (${member}, 1, 'steam', '440', 'GB', ${at})`,
  member_alert_emails: (sql, member, at) =>
    seedAlertEmails(sql, {
      confirmed: [
        { memberId: member, confirmedAt: at, expiresAt: at },
        { memberId: UNDATED, confirmedAt: at, expiresAt: at },
      ],
      unconfirmed: [{ memberId: AUTHOR, expiresAt: at }],
    }),
  game_reviews: (sql, member, at) =>
    sql`insert into game_reviews (member_id, igdb_id, rating, status, created_at, updated_at)
      values (${member}, 1, 5, 'visible', ${at}, ${at})`,
  game_review_reports: (sql, member, at) =>
    sql`insert into game_review_reports (review_id, reporter_id, reason, created_at)
      select id, ${member}, 'other', ${at} from game_reviews where member_id = ${AUTHOR}`,
  member_steam_links: (sql, member) =>
    sql`insert into member_steam_links (member_id, steam_id64)
      values (${member}, '76561198000000401')`,
  member_steam_games: (sql, member) =>
    sql`insert into member_steam_games (member_id, app_id, playtime_minutes)
      values (${member}, 440, 90)`,
  member_steam_link_requests: (sql, member, at) =>
    sql`insert into member_steam_link_requests (member_id, state_hash, expires_at)
      values (${member}, 'synthetic-state', ${at})`,
};

let fixture: MemberDataFixture;
useEventReadFixture(async (created) => {
  fixture = created;
  const sql = fixture.client;
  await sql`insert into games (igdb_id, slug) values (1, 'synthetic-game')`;
  for (const id of [AWAY, AUTHOR, UNDATED])
    await sql`insert into users (id, username, member, updated_at)
      values (${id}, ${`synthetic-${id}`}, true, ${LAST_SIGN_IN})`;
  await sql`insert into account_retention_start (started_at) values (${LAST_SIGN_IN})`;
  await sql`insert into account_retention (user_id, protected_at)
    select id, ${LAST_SIGN_IN} from users where id <> ${UNDATED}`;
  await SEEDS.member_game_lists(sql, UNDATED, LAST_SIGN_IN);
  await SEEDS.member_game_editions(sql, UNDATED, LAST_SIGN_IN);
  await SEEDS.game_reviews(sql, AUTHOR, LAST_SIGN_IN);
  for (const table of Object.keys(SEEDS) as AccountTable[])
    await SEEDS[table](sql, AWAY, LAST_SIGN_IN);
}, "Member inactivity tests");

const accountKeys = () => fixture.client<{ table: string; column: string }[]>`
  with recursive account as (
    select 'users'::regclass::oid as relation, 'id'::name as key
    union
    select fk.conrelid, source.attname
    from pg_constraint fk
    join account on fk.confrelid = account.relation
    join pg_attribute target on target.attrelid = fk.confrelid
      and target.attnum = fk.confkey[1] and target.attname = account.key
    join pg_attribute source on source.attrelid = fk.conrelid and source.attnum = fk.conkey[1]
    where fk.contype = 'f'
  )
  select relation::regclass::text as "table", key as "column"
  from account where relation <> 'users'::regclass order by 1`;

async function rowsOf(member: string) {
  const rows: Record<string, number> = {};
  for (const { table, column } of await accountKeys()) {
    const sql = fixture.client;
    const [found] = await sql`select count(*)::int as count from ${sql(table)}
      where ${sql(column)} = ${member}`;
    rows[table] = found!.count;
  }
  return rows;
}

const alertAddresses = () => fixture.client<{ member: string; confirmed: boolean }[]>`
  select member_id as member, confirmed_at is not null as confirmed
  from member_alert_emails order by member_id`;

async function prune() {
  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.set("search_path", fixture.schemaName);
  await handleScheduled(
    { cron: PRUNE_CRON, scheduledTime: Date.now(), noRetry() {} } as ScheduledController,
    {
      DATABASE_URL: url.href,
      ACCOUNT_GAME_RETENTION_ENABLED: "true",
      GAME_REVIEWS_ENABLED: "true",
    } as unknown as JobsEnv,
  );
}

it("deletes the old row in every account table of an inactive member, unless a rule keeps it", async () => {
  const tables = Object.keys(AFTER_INACTIVITY).sort();
  expect(
    await rowsOf(AWAY),
    "every table that belongs to a member needs a rule in AFTER_INACTIVITY (src/jobs/retention.ts)",
  ).toEqual(Object.fromEntries(tables.map((table) => [table, 1])));

  expect(await alertAddresses()).toEqual([
    { member: AWAY, confirmed: true },
    { member: AUTHOR, confirmed: false },
    { member: UNDATED, confirmed: true },
  ]);
  const undated = await rowsOf(UNDATED);
  expect(undated).toMatchObject({
    member_game_lists: 1,
    member_game_editions: 1,
    member_alert_emails: 1,
  });

  await prune();

  expect(
    await rowsOf(AWAY),
    "1 means the table outlived its member's last sign-in: add its delete to pgPruneStores " +
      "(src/jobs/postgres.ts) beside memberGameLists",
  ).toEqual(
    Object.fromEntries(
      tables.map((table) => [table, AFTER_INACTIVITY[table as AccountTable] === "deleted" ? 0 : 1]),
    ),
  );
  expect(
    await alertAddresses(),
    "account retention deletes only the address confirmed long ago. An unconfirmed one needs its " +
      "own grant, which the jobs Worker does not read yet (addressExpiry in src/jobs/postgres.ts)",
  ).toEqual([
    { member: AUTHOR, confirmed: false },
    { member: UNDATED, confirmed: true },
  ]);
  expect(await rowsOf(UNDATED), "a member without a sign-in date lost saves").toEqual(undated);

  // Only the missing date kept them: with an old one, the next prune deletes the same rows.
  await fixture.client`insert into account_retention (user_id, protected_at)
    values (${UNDATED}, ${LAST_SIGN_IN})`;
  await prune();
  expect(await rowsOf(UNDATED)).toMatchObject({
    member_game_lists: 0,
    member_game_editions: 0,
    member_alert_emails: 0,
  });
});
