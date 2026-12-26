-- Before any production rollout and again before seeding, verify that the live Privacy
-- Policy (HTML and Markdown) discloses the recorded sign-in date, and Privacy & Legal
-- sign-off on that disclosure. Versions 16 to 18 do not contain it.
-- Wait more than 24 hours after draining every old issuer, then drain in-flight
-- saves. See the Jobs handoff. No new or existing start means coverage is unknown.
with started as (
  insert into account_retention_start (singleton)
  select true where not exists (
    select 1 from web_sessions s
    where s.revoked_at is null and s.expires_at > statement_timestamp()
      and s.created_at > statement_timestamp() - interval '24 hours'
      and not exists (
        select 1 from account_retention r
        where r.user_id = s.user_id and r.protected_at >= s.created_at
      )
  )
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
