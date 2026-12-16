# Member erasure

`bin/erase-member.mjs` backs the published deletion promise
(`src/privacy-content.ts` "Deletion"): "Ask anytime to be removed … and we
delete your rows." A moderator who receives a removal request runs this
operator command; there is no self-serve path. Where migration 1060 is applied,
finish every erasure with [the check below](#after-migration-1060).

## Usage

```sh
node --import ./bin/ts-hook.mjs bin/erase-member.mjs --discord-id=<snowflake>
node --import ./bin/ts-hook.mjs bin/erase-member.mjs --discord-id=<snowflake> --apply
node --import ./bin/ts-hook.mjs bin/erase-member.mjs --discord-id=<snowflake> --target staging
node --import ./bin/ts-hook.mjs bin/erase-member.mjs --discord-id=<snowflake> --apply --target production --confirm <host>
```

- Dry-run is the default: it prints per-table row counts only, never row
  contents. `--apply` deletes.
- `DATABASE_URL` comes from the environment only — never argv, never logs.
  The output is one JSON line with `ok: true`, `mode`, `counts`, `passes`
  and `deletesPerPass`; the URL is never printed. `counts` keeps one key per table; `passes` is the
  number of session-chase passes executed and `deletesPerPass` the session
  rows each pass deleted, in order. A dry-run reports `passes: 0` with an
  empty list because no chase ran.
- Any host outside `agent-testdb` and loopback (`localhost`, `127.0.0.1`,
  `::1`) needs `--target staging` or `--target production`. A
  production-looking URL needs `--target production`, and `--target staging`
  on it is refused. The target is an operator assertion: the tool cannot
  verify which environment a host belongs to.
- `--apply` against a remote host also needs `--confirm <host>`, typed
  exactly as the `DATABASE_URL` host (no trimming, no case folding). A missing
  or different value is refused with `E_CONFIRM` before any connection opens.
  A remote dry-run (the default) never refuses: it prints `targetHost` and,
  without the flag, a `confirmHint`, so an agent can read the host, then
  re-run the apply with `--confirm <host>`. Local hosts ignore the flag. It is
  a non-interactive check (no prompt), so it narrows the existing destructive
  path without adding any authority.
- A remote connection must verify the server certificate. The URL needs
  `sslmode=verify-full` or `sslrootcert=system` (an alias for verify-full).
  `require`, `verify-ca`, `disable`, and other query parameters are refused.
  The driver receives only the parsed endpoint fields. Both destructive
  operator CLIs (`erase-member` and `revoke-sessions`) enforce this same
  floor through one shared core, `bin/operator-db-core.mjs`: the override
  refusal, the verify-full requirement, and the throwing client are
  identical in both.
- A loopback URL without `sslmode` connects without TLS, as
  `revoke-sessions` does. Add `sslmode=require` when the local server enforces
  TLS.
- `NODE_TLS_REJECT_UNAUTHORIZED=0` is refused for every host.
- Every refusal happens before a connection opens. Refusal messages are
  fixed strings: the URL, the password, and the Discord id never appear in
  output.
- The Discord id is validated before any connection is opened. A malformed id
  exits 2 without touching the database.

Exit codes: 0 success, 2 usage/config/refusal (including a malformed id),
1 driver/transaction failure (changes rolled back if a transaction started).

## Delete a single game review

A current member can delete their own review from the game's page. For a
private support request, verify the requester's Discord identity from their
ticket or moderator conversation and confirm which game they mean. Use that
account's Discord ID and the game's exact catalog slug, including for former
members and games that are no longer listed. Ask for clarification if the game
is ambiguous.

From a signed-in moderator session on the site, submit a same-origin JSON
`POST /admin/game-reviews` with `member` set to the verified Discord ID as a
string, `game` set to the slug, and `requestedAt` set to the support request's
UTC timestamp in ISO 8601 format with milliseconds. Reuse that timestamp for
retries so a later review of the same game stays in place. Keep the values in
the private support case. A `200` with `{"deleted":true}` confirms that the
review and its reports were deleted in the same transaction. Record this
result in the case. A `200` with `{"deleted":false}` means this request matched
no eligible review. Check the ID, slug, timestamp and any prior successful
response before telling the requester the review was deleted. The moderation
record contains the review ID, status change and moderator ID.

## Machine-readable errors (both member-data CLIs)

`erase-member` and `revoke-sessions` emit exactly one failure JSON line to
stderr: `{ "ok": false, "code": "E_TARGET", "message": "…", "next": "…" }`.
No stdout accompanies a failure. Messages and next actions are fixed strings;
argv, endpoint details, Discord ids and driver/row contents are never echoed.
Success remains one stdout JSON line with the existing count/chase fields and
additive `ok: true` (`stampsPerPass` replaces `deletesPerPass` for revocation).
`--help` exits 0 without configuration and prints usage plus this shared table.

The table is defined once in `bin/operator-cli-errors.mjs`, rendered by both
help commands and checked here by `test/operator-cli-error-table.test.mjs`.

| Code | Exit | Message | Next action |
| --- | --- | --- | --- |
| E_MODE_CONFLICT | 2 | --apply and --dry-run conflict; they cannot be used together. | Choose one mode: --dry-run (the default) or --apply. |
| E_TARGET | 2 | --target must be staging or production. | Set --target staging or --target production for the intended environment. |
| E_DUPLICATE_FLAG | 2 | A flag or Discord id was repeated. | Supply each flag and the Discord id only once. |
| E_UNKNOWN_FLAG | 2 | Unknown or unsupported flag. | Remove the unknown flag; use --help for supported options. |
| E_URL_ARG | 2 | Connection URLs are not accepted as arguments. | Supply DATABASE_URL through the environment only, never argv. |
| E_DISCORD_ID | 2 | Missing or malformed Discord id. | Supply --discord-id=<snowflake> using a nonzero, unpadded decimal Discord id. |
| E_DATABASE_URL | 2 | Refusing: DATABASE_URL is missing or invalid. | Check DATABASE_URL in the environment without logging its value. |
| E_TLS_OVERRIDE | 2 | Refusing: NODE_TLS_REJECT_UNAUTHORIZED=0 disables TLS verification. | Remove NODE_TLS_REJECT_UNAUTHORIZED=0 from the environment. |
| E_PRODUCTION_TARGET | 2 | Refusing: production database without --target production. | Verify the intended environment before selecting --target production. |
| E_REMOTE_TARGET | 2 | Refusing: remote database needs --target staging or --target production. | Verify the intended environment and supply its --target explicitly. |
| E_TLS_REQUIRED | 2 | Refusing: remote database must use sslmode=verify-full or sslrootcert=system. | Configure verified TLS in the environment URL; do not disable verification. |
| E_CONFIRM | 2 | Refusing: --apply with --target staging or --target production requires --confirm <host>. | Re-run with --confirm <host> where <host> exactly matches the DATABASE_URL host; a dry-run shows the requirement. |
| LOCK_TIMEOUT | 1 | operation failed; changes rolled back (lock timeout 55P03). | Retry once the lock clears; verify with a dry-run first. |
| TX_FAILED | 1 | operation failed; transaction rolled back if it started. | Check connectivity and migrations without logging DATABASE_URL; re-run the dry-run. |

## Bounded waits

Like `revoke-sessions`, the command sets its own session
`statement_timeout` (10s) and `lock_timeout` (5s) on its single connection
only; global database policy is unchanged. If a member row or table is
locked, the run fails bounded with exit 1 and the redacted "operation
failed; changes rolled back" message; the transaction rolls back, so a
timed-out run erases nothing and all member tables stay unchanged. A lock
timeout (SQLSTATE 55P03) carries a distinct retry hint instead of the
generic failure text. Verify with a dry-run to read the per-table counts,
then retry (re-run) the apply once the lock clears. If timeouts repeat, escalate to the DevOps &
Reliability Engineer with the redacted error and the dry-run counts; do
not retry in a loop and do not erase by another path.

For the separate case where a moderator has lost their Discord role but their
member account should remain, use the [moderator session-revocation procedure](moderator-admin-guide.md#a-moderator-lost-their-role). It explains the session expiry window and how to end active sessions without erasing member data.

## What is deleted

For ONE Discord id, in one transaction:

| Table | Column |
| --- | --- |
| `users` | `id` (PK = Discord id) |
| `profiles` | `user_id` |
| `rsvps` | `user_id` |
| `web_sessions` | `user_id` (this signs the member out everywhere) |
| `web_session_grace` | `user_id` (retired predecessor identity and bearer hashes) |
| `join_attempts` | `discord_id` |
| `event_echo_members` | `user_id` (the aggregate event echo remains) |
| `account_retention` | `user_id` (the protection date survives session expiry and can exist even if the roster write failed) |
| `member_steam_link_requests` | `member_id` (cascades from `users`; unlink also removes pending proof) |
| `member_steam_links` | `member_id` (cascades from `users`; unlink also removes the link) |
| `member_steam_games` | `member_id` (cascades from the link; opt-out also deletes imports immediately) |
| `member_game_lists` | `member_id` (cascades from `users`; wishlist and ignore entries) |
| `member_game_editions` | `member_id` (saved editions cascade from `users`) |
| `member_alert_emails` | `member_id` (cascades from `users`; price alert address and consent) |
| `game_reviews` | `member_id` (cascades from `users`; the member's reviews and the reports filed against them) |
| `game_review_reports` | `reporter_id` (cascades from `users`; reports the member filed) |

Dry-run and apply both require migration 1060. Erasure deletes the protection
date directly, even for a member with no roster row or remaining session.
The shared recording start contains no member data and stays in place.

The receipt counts direct deletes. Steam, game list, saved edition and game review rows cascade. `web_sessions` counts live
session rows and `web_session_grace` counts retired predecessor records, so a
rotated member shows 1 under each key. Dry-run includes those same rows. The
disposable-Postgres proofs in `test/session-predecessor-grace-postgres.test.ts`
and `test/session-predecessor-grace-erasure.test.ts` check dry-run, deletion,
repeat apply and preservation of another member's live session and grace.

A second apply is a no-op: every count returns 0.

### After migration 1060

Use only a checkout that includes migration 1060, even while an older Worker
serves or after a rollback. **An older command reports success and leaves the
member's sign-in date behind.** Nothing stops you from running it and nothing
reports the leftover, so check every erasure:

1. Run the command with `--apply`.
2. Run it again without `--apply`, with the same id and target. `counts` must
   contain `account_retention` and it must be `0`. Keep the result in the
   private support case.

Output without an `account_retention` count came from an older command. Repair it
from the current checkout: run `--apply` again for the same id, then the dry run
in step 2. This works even if the member has no `users` row or any other row
left. Never delete the date by hand. If the count is not `0` after the repair,
the member may have signed in again. Check that before you run it once more.

### Freed seats

Deleting a `going` RSVP frees a seat. In the same transaction, apply hands
each freed seat to the event's waitlist head, exactly as a member's own
withdrawal does (`promoteWaitlist` in `src/events/waitlist.ts`). It first
locks the member's events in id order, the same order the RSVP verbs use.
The `rsvps` trigger advances each affected event's `sync_revision`, so the
reconcile cron re-syncs Discord for published and cancelled events. The CLI
has no Worker queue, so it does not enqueue the sync itself. Nor can it retire
the Worker's isolate-local guest caches (`src/events/anon-cache.ts`), so a
guest page can show the old going count until its entry expires: up to 60 s
on `/events` and 300 s on `/events/past`. Dry-run writes nothing and promotes
no one.

### Provisional: profile rows (not yet enforced)

These rows land with the profiles changes: per-field visibility and handles
with the schema change, and profile
reports with the moderation change. Until each change merges,
`eraseMember` does not delete them — today there is nothing to delete,
because the tables, the new `profiles` columns and the banner store do not
exist yet.

| Table or store | Key | End of life |
| --- | --- | --- |
| `profiles` new columns (handle, visibility map, index opt-in, accent, banner key, links, featured games) | `user_id` | Ride the existing `profiles` row delete; no new key. |
| Banner image object (R2) | `profiles.banner_key` | Deleted with erasure. |
| `profile_reports` (planned) | subject and reporter member ids | 90-day rows; erasure deletes reports about the member and reports they filed. |

Field hides are written to `activity_log` and stay under its existing rule
(append-only moderation evidence, retained indefinitely, never edited per
subject).

## Concurrent rotations

A rotation that is already in flight when erasure reaches its session
removal cannot smuggle its successor past the erase. The session removal
repeats its DELETE with a fresh snapshot until one pass finds no session
row left for the member, and the reported `web_sessions` count is the
rows the erase itself physically deleted, accumulated across passes. The
result also reports `passes` (how many chase passes ran) and
`deletesPerPass` (session rows deleted per pass, in order), so a rotated
member's chase is visible forensically without changing the uncapped
chase itself. A rotation that starts after erasure has removed its
source fails on the missing row without minting a successor.

Boundary: this converges over rotations of sessions that existed when
erasure ran. It is not a tombstone and not a sign-in ban: a genuinely
new session created after erasure authenticates normally, and a sign-in
racing the final pass can land after it. Retained-table policy is
unchanged, and nothing here authorizes running erasure outside the
Scope below.

## What is retained and why

- Game editions saved on a game page live only in that browser, as
  `__Host-two_guest_games_<store>_<product>` cookies, whether or not the
  person was signed in. Saving and removing them write no database row, so
  erasure has nothing to delete and cannot clear them; clearing site data in
  the browser does. Games a member chose to copy to the account wishlist are
  ordinary `member_game_lists` rows and are deleted with the account.

- `events.created_by` / `featured_contents.created_by` stay in place. Each
  holds the author's Discord ID, which is identifying data, retained as the
  authorship mark on moderator content; removing it would rewrite community
  history. The mark is not rewritten per erasure request and has no separate
  TTL: it lasts as long as its content row does (deleting a featured row
  takes its mark with it; this command never deletes event rows). This
  affects only authors with a populated field, not every erased member.
- `member_data_access_logs` is immutable with a 90-day prune
  (`drizzle/1018_audit-immutability.sql`, W13 `model:prune`). Past access
  records are compliance evidence and cannot be rewritten per request.
- `activity_log` is append-only and retained indefinitely per CISO decision,
  with a three-year cutoff for `admin.game-reviews.decide` when game reviews
  are enabled. It records cutover and moderation evidence and is never edited
  per subject. See the [retention ledger](retention-ledger.md).
- `agent_event_*` (`agent_event_grants`, `agent_event_idempotency_keys`,
  `agent_event_audits`, `agent_event_hits`) are machine tables, not member
  rows. They are keyed by machine credential grant (`agent_id`, grant id),
  never by Discord id or user id, so erasing one member leaves them untouched:
  there is nothing member-keyed in them to delete. Their own cleanups still
  apply: audit and replay-key rows age out at 90 days through the daily
  `model:prune` (`AGENT_EVENT_AUDIT_RETENTION_DAYS`,
  `IDEMPOTENCY_KEY_RETENTION_DAYS` in `src/jobs/constants.ts`, wired in
  `src/jobs/cron.ts`); rate-counter rows (`agent_event_hits`) are pruned
  lazily after five minutes, like the throttle buckets below
  (`src/agent-events/rate-limit.ts`, `src/agent-events/shield.ts`); grants
  last until they expire or are disabled, with no age-based deletion. The
  published [retention ledger](retention-ledger.md) has no row for these
  tables yet, so the windows above are cited from the code, not the ledger.
- `event_search_logs` holds aggregate search counts only: one row per search
  with the normalized query text and how many results it returned — no user
  id, session, or IP by design (`src/db/admin-schema.ts`). Erasure leaves it
  because no row belongs to a member. Rows older than 90 days are deleted by
  the daily `model:prune` (`EVENT_SEARCH_LOG_RETENTION_DAYS = 90`), as
  published in the [retention ledger](retention-ledger.md).
- `board_view_logs` holds aggregate board-view counts only: board key, scope,
  season, and result count — no user id, Discord id, session, IP, or username
  by design (`src/db/admin-schema.ts`). Erasure leaves it for the same reason.
  Rows older than 90 days are deleted by the daily `model:prune`
  (`BOARD_VIEW_LOG_RETENTION_DAYS = 90`), as published in the
  [retention ledger](retention-ledger.md).
- `web_oauth_journeys` holds short-lived login handshake rows keyed by a
  random state hash (`state_hash`, flow, expiry) — no member columns, so
  erasure has nothing to delete. Each handshake expires after ten minutes
  (`OAUTH_JOURNEY_TTL_SECONDS = 600` in `src/oauth-journeys.ts`) and expired
  rows are swept when the next login starts (`sweepExpired`, called from
  `src/auth/routes.ts` and `src/join/route-start.ts`), as published in the
  [retention ledger](retention-ledger.md).
- `waitlist_offers` (dormant) has no member or event column: each row
  references only its RSVP (`rsvp_id`, `ON DELETE CASCADE`), so the RSVP
  delete above removes any offer and its notification key. Erasure has nothing
  else to delete; see the [retention ledger](retention-ledger.md).
- The Discord-side mirror (roles, messages, tickets) is out of scope here:
  Discord is governed by Discord's own privacy policy, and removal there
  happens through Discord's moderation tools, not this command.

## Throttle buckets (ephemeral, self-deleting)

`web_throttle_hits.bucket` embeds a Discord id in these budgets:
`rsvp-write:<discord id>` (`src/events/rsvp.ts`),
`profile-write:<discord id>` (`src/profiles/routes-admission.ts`),
`steam-sync-member:<discord id>` (`src/steam/sync.ts`) and
`account-games-member:<discord id>` (`web/src/lib/server/account-member.ts`).
These rows are not
deleted by `eraseMember`. Five minutes is an age cutoff, not a physical
deletion deadline: an expired row survives until a later cleanup deletes it,
so a quiet site can hold expired rows past the five-minute mark — there is no
exact-five-minute deletion guarantee. Cleanup is lazy and path-dependent: the
rsvp path prunes expired rows before judging the budget (`pruneThrottle` in
`src/events/rsvp.ts`), so a request refused on budget or a closed event has
already run the shared prune (an unknown-event id exits before the prune);
the join admission path (`checkJoinThrottle`
in `src/join/service.ts`, shared by the profile path) judges and records
first, then prunes expired rows after every verdict, admitted or refused
(a throttle-admitted profile write still prunes before the owner check can
refuse it). The Steam sync and account game list buckets go through
`checkWebThrottle`, which also prunes after every verdict. All prunes are bounded by
`THROTTLE_COUNTER_RETENTION_MINUTES = 5` in `src/http/throttle.ts`.
`test/member-erasure-coverage.test.ts`
pins this: it fails on any new member-keyed column or `*-write:${...}` bucket
that is neither erased above nor documented here with its own deletion proof.
`test/privacy-deletion-exceptions.test.ts` pins the public Deletion wording:
creator marks and residual Discord-keyed counters are named without promising
immediate erasure of either.

## Scope

No production run in the authoring card: a staging dry-run is the most it
may do. Tests run only against `agent-testdb` (or the CI Postgres service)
through `test/helpers/member-data-db.ts` fixtures with disposable schemas —
never staging or production data.
