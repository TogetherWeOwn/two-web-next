# TWO web verification map

This directory is the maintained source for verifying user-facing behavior of TWO web against the built SvelteKit Cloudflare Worker and a disposable Postgres database. Read this index, run [Launch and Doctor](../SKILL.md), then follow the matching feature file.

## Baseline preconditions

- Build the SvelteKit Worker with `npm --prefix web run build`.
- Set `DATABASE_URL` to the disposable test Postgres cluster (`postgres://agent_test@agent-testdb:5432/postgres`).
- Start an isolated instance with `$ctl start --state "$run"` and verify `$ctl doctor --state "$run"` returns `ok: true`.
- Keep `$proof` outside `$run` so cleanup preserves all artifacts.
- Never drive an instance started outside your verification run, and never point at staging or production.

## Driving conventions

- Start each recipe from a clean seed (`$ctl reset --state "$run"` between features on a shared run).
- Prefer ARIA roles, accessible names, labels, and `data-testid` handles over CSS layout selectors.
- Verify every feature at both `desktop` (`1280x800`) and `mobile` (`390x844`) viewports and open every captured PNG.
- Run `$ctl errors --state "$run"` at the end of every feature and require an empty error list.

## Proof and skip reporting

- Capture both the action and the resulting state, not only the final screen.
- Pair UI captures (`.png` and `.aria.txt`) with second-view, HTTP (`fetch`), clipboard, or Postgres (`db`) proof of side effects.
- Record the git revision, feature ID, entry point, and viewport with each artifact.
- If a fixture lacks a precondition, report a failure with the attempted command and missing precondition. Never weaken a journey to pass.
- Do not claim an untested entry point as verified through another path.

## Feature entry contract

Each feature file begins with an H1 title and one paragraph describing the user-visible behavior, followed by four H2 sections in order:

1. `Sub-features` lists short IDs and one line per behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with <harness>` starts with `Preconditions:` and pairs each user action with exact commands and observable results.
4. `Gotchas` lists traps that can waste or invalidate a run.

## Features

| Journey | Entry points | Proof |
| --- | --- | --- |
| [Show and hide past events](past-events.md) | Closed list on `/events`, expanded `?past=1` link, browser history | Cards and URL agree after clicks, Back, and Forward |
| [Search the schedule](event-search.md) | Saved search URL, search box with JavaScript off | Matching cards highlight the query across pages and history, and Clear preserves the game filter |
| [Copy a calendar subscription](subscription.md) | `/events` and `/events/past` subscription help, `/events.ics` | Clipboard gets the query-free `.ics` URL, denied mode falls back cleanly, and `/events.ics` serves valid iCalendar data |
| [RSVP and join a waitlist](event-rsvp.md) | Event page `/e/[key]` as guest and member | Member RSVP persists in a second tab and Postgres `rsvps`, and a full event queues on the waitlist |
| [Browse members, privacy, and leaderboards](members-privacy.md) | `/members`, `/members/[user]`, `/leaderboards/members` | Guests redirect to sign-in; opting out hides a member from both directory and leaderboard for other members and in Postgres |
| [Manage events as a moderator](admin-events.md) | `/admin/events/new`, `/admin/events`, public `/events` and `/e/[key]` | Non-moderators get 403; draft creation, publish, RSVP pause/reopen, and cancel reflect on public pages and `activity_log` |
| [Choose and share a game](game-picker.md) | Direct link, crossplay checker via FAQ, shared pick | A second tab restores the chosen game, group size, and crossplay option with JavaScript off |
| [Follow a store offer to its game](game-offer.md) | Offer link, deal card on `/deals` | The game page shows that offer's edition, platform, and recorded price, or rejects a namesake offer |
| [Save games and price alerts](saved-games.md) | Game page link, `/profile` | A second tab shows the saved edition and alert; another member sees neither |
| [See Discord change on an open page](live-discord.md) | Homepage, event page, `/join` | Open pages update without reload, honor privacy hides, and recover after restart or offline spells |

Offline runs stub only the four external boundaries named in [SKILL.md](../SKILL.md#evidence). They cannot establish live Discord OAuth sign-in, live store prices, or external email/Discord DM delivery.
