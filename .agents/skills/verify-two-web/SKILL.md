---
name: verify-two-web
description: Verify TWO web user workflows in headless Chromium against the built SvelteKit Cloudflare Worker and a disposable Postgres database. Use for events, event search, past events, calendar subscriptions, RSVP and waitlists, member directory and privacy, leaderboards, moderator event management, Game Picker, game page offers, saved games, price alerts, and live Discord updates.
---

# Verify TWO web in Chromium

Read the [feature map](features/README.md) before driving the app, then follow the matching feature file. For manual exploration outside this map, see [test-app](../test-app/SKILL.md). Leave the GitHub-only Playwright configs and the staging-backed preview Worker alone.

## Launch

Run from the repository root with Node 24, both lockfile installs (`make deps`), and Playwright Chromium (`node_modules/.bin/playwright install chromium`). Point `DATABASE_URL` at the [disposable test database](../../../docs/internals/15_testing.md#where-tests-live), such as `postgres://agent_test@agent-testdb:5432/postgres`. Never point at staging or production.

Keep run state (`$run`) and proof artifacts (`$proof`) in separate directories so cleanup removes scratch state and preserves proof. If you will delete this worktree later, set `proof_root` to a persistent directory outside the worktree first.

```bash
set -eo pipefail
umask 077
skill=.agents/skills/verify-two-web
ctl="$skill/two-web.mjs"
run=$(mktemp -d)
proof=$(mktemp -d "${proof_root:-$(git rev-parse --path-format=absolute --git-dir)}/verify-two-web.XXXXXX")
printf 'run=%s\nproof=%s\n' "$run" "$proof"
git rev-parse HEAD > "$proof/revision"
npm --prefix web run build
"$ctl" start --state "$run" | tee "$proof/start.json"
```

`start` bundles the built SvelteKit Cloudflare Worker with `LiveHub`, starts Miniflare on a fresh loopback port, creates a run-owned disposable Postgres database (`two_web_next_tog<digits>`), runs all Drizzle migrations, seeds deterministic synthetic members, events, games, and deals, and launches headless Chromium with an offline proxy. Concurrent runs get separate ports and databases and do not touch port `8787`.

For stateless guest routes that need no database, pass `--no-db` to `start`.

## Doctor

Run `doctor` after every `start`, before the first drive, and after any unexpected failure. Stop and inspect `$run/server.log` if it exits non-zero.

```bash
"$ctl" doctor --state "$run" | tee "$proof/doctor.json"
```

`doctor` is read-only. It requires `ok: true` and verifies all of these in one call:

- The instance PID is alive and serves the recorded loopback origin.
- The running Worker SHA-256 matches the current `web/.svelte-kit/cloudflare/_worker.js` on disk.
- `GET /up` returns `200`, `x-two-origin: two-web-next`, `db: "ok"`, and `pendingMigrations: 0` (when started with a database).
- `GET /`, `/tools/game-picker`, and `/events` return `200` with `x-two-renderer: kit`.
- `GET /auth/status` confirms `guest` is signed out while `member` and `moderator` are signed in, and `GET /admin/events` returns `403` for `member` and `200` for `moderator`.
- Zero errors have been recorded.

## Drive

Drive the live instance through `$ctl` using ARIA roles, accessible names, labels, `data-testid` handles, and route paths.

```bash
"$ctl" goto --state "$run" --tab main --actor guest --viewport desktop "/events?game=Chess&page=2"
"$ctl" click --state "$run" --tab main --role link --name "Show past events"
"$ctl" wait --state "$run" --tab main --text "Past Chess gathering 1"
"$ctl" capture --state "$run" --tab main --out "$proof/past-open-desktop"
"$ctl" errors --state "$run"
```

Key options on `goto`:

- `--tab <name>` isolates independent browser contexts (for example a second tab or second member).
- `--actor guest|member|subject|moderator|outsider` attaches a fresh signed session cookie for that synthetic actor.
- `--viewport desktop|mobile` selects `1280x800` or `390x844`.
- `--js on|off` toggles JavaScript for no-JavaScript checks.
- `--clipboard allow|deny` tests clipboard writes and denied-permission fallbacks.

Available driving subcommands: `goto`, `click`, `fill`, `select`, `check`, `uncheck`, `press`, `back`, `forward`, `reload`, `wait`, `text`, `state`, `clipboard`, `close-tab`, `fetch`, `db`, `errors`, and `reset`. Run `reset` between journeys on the same instance to close tabs, clear errors, and restore the clean seed without rebuilding or restarting.

Specialized journeys that test live Discord WebSockets, recorded Game Data API price tiers, or standalone no-JS Game Picker runs ship dedicated scripts that start and dispose of their own Miniflare Worker and Chromium:

- [Game Picker](features/game-picker.md) uses `pick-game.mjs`.
- [Game page offers](features/game-offer.md) and [saved games and price alerts](features/saved-games.md) use `visit-game.mjs`.
- [Live Discord updates](features/live-discord.md) uses `visit-live.mjs` and `visit-live-stale.mjs`.

## Evidence

Store every artifact under `$proof`, never inside `$run` and never tracked in Git. `capture` refuses paths inside `--state`.

Each verification proof must include:

- The git revision (`$proof/revision`), commands run, and entry points driven.
- Both action and resulting state at `1280x800` (desktop) and `390x844` (mobile) via `capture` (`.png` and `.aria.txt`), with every PNG opened and inspected for labels, contrast, and layout.
- Side-effect proof through a second view (`--tab` with another context or actor), browser history, clipboard read, HTTP response (`fetch`), or Postgres inspection (`db`).
- Clean `errors` output (`[]`).

Only four external boundaries are stubbed offline: recorded Game Data API responses from [test/fixtures/two](../../../test/fixtures/two), an empty Discord scheduled-events list, synthetic Discord widget JSON, and an inline SVG avatar for `cdn.discordapp.com/avatars/`. Every other browser or Worker outbound request is blocked and fails `errors`.

## Cleanup

Always run `stop` after every pass, including failed runs.

```bash
"$ctl" stop --state "$run"
rm -rf -- "$run"
ls -la "$proof"
```

`stop` closes Chromium, disposes Miniflare, confirms `fetch(origin)` rejects, drops the run's disposable Postgres database, and removes `$run/instance.json`. It signals only the PID recorded in `$run/instance.json` and never kills by process name. Confirm `$proof` still contains your logs, screenshots, and ARIA snapshots after cleanup.

## Helpers

All executable scripts live in `.agents/skills/verify-two-web/`:

- [two-web.mjs](two-web.mjs) launches, doctors, drives, inspects, resets, and stops the real built Worker and disposable database (`./.agents/skills/verify-two-web/two-web.mjs --help`).
- [pick-game.mjs](pick-game.mjs) runs the no-JS Game Picker and FAQ crossplay journey (`./.agents/skills/verify-two-web/pick-game.mjs --doctor | NEW_DIR`).
- [visit-game.mjs](visit-game.mjs) runs recorded game offers, saved editions, and price alerts (`DATABASE_URL=... ./.agents/skills/verify-two-web/visit-game.mjs --doctor | offers|saved|alert NEW_DIR`).
- [visit-live.mjs](visit-live.mjs) and [visit-live-stale.mjs](visit-live-stale.mjs) drive `LiveHub` WebSockets, member voice names, recovery, and staleness bounds (`DATABASE_URL=... ./.agents/skills/verify-two-web/visit-live.mjs NEW_DIR`).

Support modules used by these helpers: [seed-fixture.mjs](seed-fixture.mjs), [offline-worker.mjs](offline-worker.mjs), and [live-fixture.mjs](live-fixture.mjs).
