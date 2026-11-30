# Steam data for TWO Bot

Store `two_bot_reader`'s DSN as `BOT_V1_DATABASE_URL` in the bot's secret store.

| View | Columns in order |
| --- | --- |
| `bot_v1.member_steam_link` | `discord_user_id text`, `steam_id64 text`, `linked_at timestamptz`, `profile_public boolean`, `last_synced_at timestamptz` |
| `bot_v1.member_steam_games` | `discord_user_id text`, `app_id bigint`, `playtime_forever_min integer`, `playtime_2w_min integer`, `last_played_at timestamptz` |
| `bot_v1.contract_meta` | `version text`, `applied_at timestamptz` |

Join on `discord_user_id` (a Discord snowflake). Games use `(discord_user_id, app_id)`.
Missing activity and unknown visibility are `NULL`. Returned games imply `profile_public = true`.
Append columns at the end of a view. Use `bot_v2` for a breaking change.

The views expose current members who opted into sync and allow community game snapshots.
Unlink, withdrawal, opt-out, or erasure removes their rows from subsequent reads immediately.
After each successful full refresh, replace the cached snapshot and delete missing rows,
including when a view returns zero rows.

Run `db-migrate` on `main` after `1043` with `target=staging` and `apply_bot_v1=true`.
It applies [the SQL](../sql/bot_v1.sql) and verifies read-only access as `two_bot_reader`.
Reapplying preserves activation and first install time. A new reader starts `NOLOGIN`.

Only metadata is visible while `bot_v1._contract_state.steam_linking_enabled` is `false` (the default).
Production activation of this switch and the Worker `STEAM_LINKING_ENABLED` flags requires
Privacy v10 and the release gate. The gate also controls credential creation and handoff.
