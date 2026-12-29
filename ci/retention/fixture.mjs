import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { seedAlertEmails } from "../../test/helpers/alert-emails.ts";

export async function seed(sql) {
  await sql`insert into games (igdb_id, slug) values (990001, 'retention-fixture')`;
  await sql`insert into users (id, username, member, created_at, updated_at)
    select id, 'Synthetic', true, '2021-01-01T00:00:00Z', '2022-01-01T00:00:00Z'
    from unnest(array['edition', 'wish', 'alert', 'ignore', 'login', 'session', 'fresh', 'undated']) as u(id)`;
  // The recent login's roster refresh failed, so only its sign-in date is recent.
  // The undated member looks just as old but has no sign-in date, so every save stays.
  await sql`insert into account_retention_start (started_at) values ('2021-01-01T00:00:00Z')`;
  await sql`insert into account_retention (user_id, protected_at)
    select id, case when id = 'login' then now() else '2022-01-01T00:00:00Z' end
    from users where id <> 'undated'`;
  await sql`insert into web_sessions (token_hash, user_id, username, member, expires_at)
    values ('fixture', 'session', 'Synthetic', true, now() + interval '1 hour')`;
  await sql`insert into member_game_editions (member_id, igdb_id, store, product_id, region, edition, platform, added_at)
    select id, 990001, 'steam', '42', 'us', 'Deluxe', 'PC', '2022-01-01T00:00:00Z'
    from users where id in ('edition', 'login', 'session', 'undated')`;
  await sql`insert into member_game_editions (member_id, igdb_id, store, product_id, region)
    values ('edition', 990001, 'steam', '42', 'gb')`;
  await sql`insert into member_game_lists (member_id, igdb_id, list, added_at)
    select id, 990001, case when id = 'ignore' then 'ignored' else 'wishlist' end,
      case when id = 'fresh' then now() else '2022-01-01T00:00:00Z' end
    from users where id <> 'edition'`;
  await sql`update member_game_lists set alert_below_cents = 500, alert_email = true,
    alert_set_at = '2022-02-01T00:00:00Z' where member_id = 'alert'`;
  // Inactivity removes a confirmed address. The switch alone never removes an unconfirmed one.
  await seedAlertEmails(sql, {
    confirmed: ["alert", "login", "undated"].map((memberId) => ({
      memberId,
      confirmedAt: "2022-01-01T00:00:00Z",
      expiresAt: "2022-01-08T00:00:00Z",
    })),
    unconfirmed: [{ memberId: "session", expiresAt: "2022-01-08T00:00:00Z" }],
  });
}

// Twelve UTC months before leap day. Hold one timestamp old and vary the other.
export async function seedBoundary(sql) {
  const edge = "2023-02-28T00:00:00Z";
  const past = "2023-02-27T23:59:59.999Z";
  await sql`insert into users (id, username, member, created_at, updated_at)
    values ('login-at', 'Synthetic', true, '2021-01-01T00:00:00Z', '2022-01-01T00:00:00Z'),
           ('login-past', 'Synthetic', true, '2021-01-01T00:00:00Z', now()),
           ('save-new', 'Synthetic', true, '2021-01-01T00:00:00Z', '2022-01-01T00:00:00Z'),
           ('save-at', 'Synthetic', true, '2021-01-01T00:00:00Z', '2022-01-01T00:00:00Z'),
           ('save-past', 'Synthetic', true, '2021-01-01T00:00:00Z', '2022-01-01T00:00:00Z')`;
  await sql`insert into account_retention (user_id, protected_at)
    values ('login-at', ${edge}), ('login-past', ${past}), ('save-new', '2022-01-01T00:00:00Z'),
           ('save-at', '2022-01-01T00:00:00Z'), ('save-past', '2022-01-01T00:00:00Z')`;
  await sql`insert into member_game_lists (member_id, igdb_id, list, added_at)
    values ('login-at', 990001, 'wishlist', '2022-01-01T00:00:00Z'),
           ('login-past', 990001, 'wishlist', '2022-01-01T00:00:00Z'),
           ('save-new', 990001, 'wishlist', '2023-02-28T00:00:00.001Z'),
           ('save-at', 990001, 'wishlist', ${edge}),
           ('save-past', 990001, 'wishlist', ${past})`;
  await sql`insert into member_game_editions (member_id, igdb_id, store, product_id, region, added_at)
    select member_id, igdb_id, 'steam', '42', 'us', added_at from member_game_lists
    where member_id in ('login-at', 'login-past', 'save-new', 'save-at', 'save-past')`;
}

// The runbook statement. Run it after cleanup is off and before an older issuer returns.
export async function interrupt(sql) {
  const rows = await sql`update account_retention_start set interrupted_at = statement_timestamp()
    where interrupted_at is null returning started_at = '2021-01-01T00:00:00Z' as unchanged`;
  assert.deepEqual([...rows], [{ unchanged: true }]);
}

export function verify(before, after, stage) {
  assert(stage === "native" || stage === "boundary");
  const native = stage === "native";
  const {
    member_game_editions: editions,
    member_game_lists: lists,
    member_alert_emails: emails,
  } = before;
  assert.equal(editions.length, native ? 5 : 9);
  assert.equal(lists.length, native ? 7 : 10);
  assert.equal(emails.length, native ? 4 : 3);
  assert.equal(before.web_sessions.length, 1);
  assert(!lists.some((row) => row.member_id === "edition"));
  const expired = ["login-past", "save-past"];
  const expected = {
    ...before,
    member_game_editions: editions.filter(({ member_id, region }) =>
      native ? member_id !== "edition" || region !== "us" : !expired.includes(member_id),
    ),
    member_game_lists: lists.filter(
      ({ member_id }) => !(native ? ["wish", "alert"] : expired).includes(member_id),
    ),
    member_alert_emails: emails.filter(({ member_id }) => member_id !== "alert"),
  };
  assert.equal(expected.member_game_editions.length, native ? 4 : 7);
  assert.equal(expected.member_game_lists.length, native ? 5 : 8);
  assert.equal(expected.member_alert_emails.length, 3);
  assert(isDeepStrictEqual(after, expected), "Unexpected retention result");
}
