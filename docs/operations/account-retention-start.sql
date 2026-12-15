-- Before any production rollout and again before seeding, verify live v16
-- (HTML and Markdown) and Privacy & Legal sign-off on the separate date disclosure.
-- Run once after verifying every issuer. See the Jobs handoff for prerequisites.
with started as (
  insert into account_retention_start default values
  on conflict (singleton) do nothing
  returning started_at
), owners as (
  select member_id from member_game_lists
  union select member_id from member_game_editions
  union select member_id from member_alert_emails
), seeded as (
  insert into account_retention (user_id, protected_at)
  select u.id, s.started_at
  from started s cross join owners o join users u on u.id = o.member_id
  for key share of u
  on conflict (user_id) do nothing
  returning 1
)
select (select started_at from started) as new_start, count(*) as seeded_owners from seeded;
