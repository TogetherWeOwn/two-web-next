# Steam data for TWO Bot

TWO Bot reads the web database as `two_bot_reader` using the secret named
`BOT_V1_DATABASE_URL`. Keep the DSN in the bot's secret store. Its value must
never appear in a PR, log, command argument, or document.

| View | Columns in order |
| --- | --- |
| `bot_v1.member_steam_link` | `discord_user_id text`, `steam_id64 text`, `linked_at timestamptz`, `profile_public boolean`, `last_synced_at timestamptz` |
| `bot_v1.member_steam_games` | `discord_user_id text`, `app_id bigint`, `playtime_forever_min integer`, `playtime_2w_min integer`, `last_played_at timestamptz` |
| `bot_v1.contract_meta` | `version text`, `applied_at timestamptz` |

Join on the Discord snowflake in `discord_user_id`. A game is keyed by
`(discord_user_id, app_id)`. Missing Steam activity fields are `NULL`. A
nonempty Steam library implies `profile_public = true`; an empty or hidden
library leaves visibility unknown. The metadata view shows the first install
time. Append columns at the end of a view. Use `bot_v2` for a breaking change.

The views contain current members who opted into Steam sync and have no
community game snapshot opt-out. Unlink, withdrawal, opt-out, or erasure
removes the affected rows from subsequent reads immediately. On each
successful full refresh, replace the bot's cached snapshot and delete rows
missing from either view, including when a view returns zero rows.

After migration `1042`, dispatch the `db-migrate` workflow on `main` with
`target=staging` and `apply_bot_v1=true`. It applies [the contract SQL](../sql/bot_v1.sql)
with the protected staging owner, then reads all three views as `two_bot_reader`
and checks that base tables and writes are denied. Reapplying preserves the
activation switch and install time. The reader starts as `NOLOGIN` unless it
was provisioned separately.

The database switch `bot_v1._contract_state.steam_linking_enabled` starts
`false`, so only metadata is readable until activation. Keep it and the web and
jobs `STEAM_LINKING_ENABLED` flags off in production until Privacy v10 is live.
Coordinate changes to all three through the production release gate. The same
gate controls creation and handoff of the production reader credential.
