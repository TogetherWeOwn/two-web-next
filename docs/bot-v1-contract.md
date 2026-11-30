# Steam data for TWO Bot

TWO Bot reads as `two_bot_reader` using `BOT_V1_DATABASE_URL`. Keep its value
in the bot's secret store and out of logs, arguments, and PRs.

| View | Columns in order |
| --- | --- |
| `bot_v1.member_steam_link` | `discord_user_id text`, `steam_id64 text`, `linked_at timestamptz`, `profile_public boolean`, `last_synced_at timestamptz` |
| `bot_v1.member_steam_games` | `discord_user_id text`, `app_id bigint`, `playtime_forever_min integer`, `playtime_2w_min integer`, `last_played_at timestamptz` |
| `bot_v1.contract_meta` | `version text`, `applied_at timestamptz` |

Join on the Discord snowflake in `discord_user_id`. Games use the key
`(discord_user_id, app_id)`. Missing activity and unknown visibility are
`NULL`. A nonempty library implies `profile_public = true`. Append columns
at the end of a view. Use `bot_v2` for a breaking change.

The views contain current members who opted into Steam sync and have no
community game snapshot opt-out. Unlink, withdrawal, opt-out, or erasure
removes the affected rows from subsequent reads immediately. On each
successful full refresh, replace the bot's cached snapshot and delete rows
missing from either view, including when a view returns zero rows.

Run `db-migrate` on `main` after migration `1043` with `target=staging` and
`apply_bot_v1=true`. It applies [the SQL](../sql/bot_v1.sql) and verifies
read-only access as `two_bot_reader`. Reapplying preserves activation and
first install time. A newly created reader starts `NOLOGIN`.

The database switch `bot_v1._contract_state.steam_linking_enabled` starts
`false`. Only metadata is available while it is off. Production activation
of this switch and the Worker `STEAM_LINKING_ENABLED` flags requires Privacy v10
and the release gate, which also controls credential creation and handoff.
