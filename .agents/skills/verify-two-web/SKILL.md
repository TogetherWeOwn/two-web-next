---
name: verify-two-web
description: Verify TWO web visitor workflows in Chromium. Use for the Kit Game Picker, game page offers, saved games, price alerts, live Discord data, event search, past events, and calendar subscriptions without Discord or live prices.
---

# Verify TWO web in Chromium

Choose a journey in the [feature map](features/README.md). For other flows see [test-app](../test-app/SKILL.md). Leave the GitHub-only Playwright configs and the staging-backed Kit preview alone.

## Launch

Use Bash at the root of a private checkout with Node 24, both lockfile installs (`make deps`), and Playwright Chromium (`node_modules/.bin/playwright install chromium`). Use a clean checkout without local env files or credentials. Builds share generated files, so use separate worktrees for simultaneous builds.

Run the blocks in one fresh Bash shell. If you will remove this worktree, set `proof_root` to a persistent local directory first.

```bash
set -eo pipefail
umask 077
proof=$(mktemp -d "${proof_root:-$(git rev-parse --path-format=absolute --git-dir)}/verify-two-web.XXXXXX")
basename "$proof"
git rev-parse HEAD > "$proof/revision"
skill=.agents/skills/verify-two-web
tmp=$(mktemp -d)
readonly tmp
trap 'rm -rf -- "$tmp"' EXIT
two_web_local() {
	env -i PATH="$PATH" HOME="$tmp" TMPDIR="$tmp" npm_config_offline=true \
		npm_config_update_notifier=false WRANGLER_SEND_METRICS=false \
		PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}" "$@"
}
two_web_local npm --prefix web run build
```

Each command below starts its own instance and closes it on exit. Game Picker, the game page and live Discord data run the built Worker in Miniflare on a fresh loopback port. Calendar commands run the Kit renderer and shipped scripts inside Playwright with synthetic event rows.

The game page, saved games and live Discord data also need `DATABASE_URL` set to the [disposable test database](../../../docs/internals/15_testing.md#where-tests-live). Each run migrates its own schema there and drops it on exit. Prices come from the [recorded responses](../../../test/fixtures/two).

## Doctor

Run the check for the chosen journey first and after any failure. Stop if it fails. For a Worker journey, require exit 0 and `PASS` at both widths. The launcher rejects an error status, a page Kit did not render, a script error, any request that leaves the Worker without a recording, and a Worker that outlives the run.

```bash
two_web_local "$skill/pick-game.mjs" --doctor | tee "$proof/doctor.log"
```

```bash
two_web_game() {
	two_web_local env DATABASE_URL="$DATABASE_URL" "$skill/visit-game.mjs" "$@"
}
two_web_game --doctor | tee "$proof/game-doctor.log"
```

For the calendar, require both Kit controls to load a heading and the calendar feed link without script errors. The last argument gives the expected number of passing cases. A stale test filter can otherwise pass with only one entry point.

```bash
two_web_calendar() {
	two_web_local env DEBUG=pw:api NAVIGATION_EVIDENCE_DIR="$proof/navigation" \
		node_modules/.bin/vitest run -c "ci/$1-browser.vitest.ts" -t "$2" \
		--no-cache --reporter=tap-flat > "$proof/$3.log" 2>&1
	awk -v expected="$4" '
		/^ok [0-9]+ - / && !/# (SKIP|TODO)/ { print; passed++ }
		END { print passed + 0, "of", expected, "passed"; exit passed != expected }
	' "$proof/$3.log"
}
two_web_calendar calendar-subscription 'kit-.*positive control' calendar-doctor 2
```

## Drive

For [Game Picker](features/game-picker.md), run the whole trip through the FAQ and crossplay checker. Use a new proof directory for each attempt.

```bash
two_web_local "$skill/pick-game.mjs" "$proof/picker" | tee "$proof/picker.log"
```

For the game page, run the `two_web_game` command in the selected feature file.

For [live Discord data](features/live-discord.md), run the command in its feature file.

For the calendar, run the `two_web_calendar` command in the selected feature file. Check the names of the passing cases. On failure, inspect the corresponding log in the printed directory.

## Evidence

Keep the revision, commands, entry points, actions, and observed outcomes with the logs in `$proof`. Open every PNG. Check labels, focus, contrast, and layout at 1280×800 and 390×844. Compare Game Picker's Worker hashes, navigation log, and ARIA snapshots. Check the calendar log for the Playwright actions and matching assertions.

Use the real controls. Verify effects through a second view, browser history, or the clipboard write. Never count fixture setup or a test endpoint as the action. Stub only external boundaries. Check the requests and cookies before claiming isolation. Keep proof local and out of Git.

## Cleanup

The helpers and the calendar suites close what they start. Never kill by name. Exit the shell to remove its scratch directory. Reopen the proof by its printed directory name under `proof_root` or the worktree's Git directory. Confirm the logs and captures survived before removing the worktree.

## Helpers

[pick-game.mjs](pick-game.mjs), [visit-game.mjs](visit-game.mjs) and [visit-live.mjs](visit-live.mjs) drive the pages. [offline-worker.mjs](offline-worker.mjs) starts the Worker and Chromium for all three. The calendar commands use the existing Vitest browser suites.
