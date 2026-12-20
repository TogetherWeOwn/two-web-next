# TWO web

Together We Own runs on Cloudflare Workers. Keep Discord sign-in, sessions and RSVPs working through every deploy. Protect member data from loss and disclosure.

Choose the smallest change that meets the request. Prefer inferred types and avoid type-system escape hatches. Replace repeated mistakes with checks. Follow the developer's stated preferences. If a rule conflicts with the task, explain the conflict and get human sign-off before breaking it.

Use **member** for someone signed in with Discord, **moderator** for a member with the moderator role, **visitor** for someone signed out and **operator** for a maintainer with production access.

## Safety

- Use synthetic members only. Keep credentials, Discord IDs, member data, private paths, internal card IDs (`TOG-`, `PAP-`) and personal names out of public files, commits, pull requests, comments and logs.
- Use only the disposable database (`agent-testdb` or CI Postgres) for tests. Never run tests, probes or migrations against staging or production yourself. Stop and report a credential failure. Do not try another credential.
- `BOT_DB` is read-only. Get the owner's approval for any production-facing tool. Never rename live resources or deploy `web/wrangler.production.jsonc` directly.
- Every merge to `main` deploys production, including migrations, without further approval. Merge only after review and a green `Check`. Deploy production only through [the production workflow](.github/workflows/deploy-production.yml). Fix forward with a fix PR, or a revert PR that keeps everything [the release guide](docs/operations/03_release.md#seven-day-expiry-fix-forward) lists.
- Never use `pkill -f`, pipe `pgrep` to `kill`, or kill by name, pattern or worktree path. Other servers and your agent can match. Stop only a PID captured at spawn or the owner of your port from `ss -H -ltnp` after confirming `/proc/<pid>/cwd` is this worktree.
- Run servers and builds from your shell. Detach only if asked. Stop background tasks through the harness that started them. Put extra worktrees beside this one and remove them when done.

## Before editing

Read the guides for each area you touch.

| Area | Read first |
| ---- | ---------- |
| Architecture | [Overview](docs/architecture.md), [glossary](docs/internals/00_glossary.md), [renderer decision](docs/adr/0001-sveltekit-page-renderer.md) |
| Sign-in, sessions, member data | [Threat model](docs/threat-model.md), [erasure](docs/member-erasure.md) |
| Database, migrations | [Migrations](docs/db-migrations.md), [outages](docs/db-outage-matrix.md) |
| Configuration, bindings, secrets | [Configuration](docs/config.md) |
| Deploy, rollback, queues | [Runbook](docs/runbook.md), [release and previews](docs/operations/03_release.md) |
| Moving routes to Kit | [Cutover](docs/cutover-gates.md), [parity](docs/kit-parity-gates.md) |
| Testing | [Testing](docs/internals/15_testing.md) |
| Security audits and triage | [Security](SECURITY.md). Focus on member risks. Give development and maintainer-only issues less weight. |

Before changing browser-facing code in `web/`, search with two to five words and retrieve the relevant guide.

```sh
DISABLE_TELEMETRY=1 npm_config_ignore_scripts=true npx -y modern-web-guidance@latest search "<capability>"
DISABLE_TELEMETRY=1 npm_config_ignore_scripts=true npx -y modern-web-guidance@latest retrieve "<id>"
```

Apply relevant guidance and name the guide in the PR.

## Verifying

See [development](docs/operations/00_development.md) for setup. Before pushing, run `make fmt lint typecheck` and the narrowest applicable `make test` target. Iterate with `make test TEST_ARGS=<file>` and `make typecheck`. Leave full suites and matrices to CI unless asked.

Keep new tests only when they meet [the testing criteria](docs/internals/15_testing.md#what-to-test). A temporary reproduction can prove a fix. Rarely add a standalone test file for a single bug.

For user-facing changes, check each item below and report which applied.

- The SvelteKit app in `web/` serves the apex. Put new pages there. Change legacy Hono pages in `src/` only for fixes.
- Use a new Drizzle migration for schema changes. Keep the old Worker compatible. Contract only in a later release with a `-- contract: <why>` marker.
- Add new bindings, variables and secrets to each applicable Wrangler environment. Include names only in `.dev.vars.example`. Verify the [configuration reference](docs/config.md) describes the actual behavior.
- Record each new read of another member's data. Refuse the read if recording fails.
- Use TWO design tokens. Check labels, focus order and contrast. The primary agent runs [test-app](.agents/skills/test-app/SKILL.md) and captures desktop and phone screenshots of the real flow. Inspect layout, hierarchy and usability. Fix rough spots and repeat. Subagents must not start dev servers.
- Check whether existing guidance is still accurate.

## Pull requests

Open a PR only when explicitly asked. Keep one request per PR and split only on request. Follow the [PR template](.github/pull_request_template.md) for the title, explanation, verification evidence and model attribution. Upload before and after images for UI changes and a short video for motion or timing. Never commit PR evidence. For outside contributions follow [CONTRIBUTING.md](CONTRIBUTING.md#one-problem).

When babysitting, watch the PR with forge tooling and end the turn. Do not poll or sleep. Verify each bot finding against the source. Fix real issues and dismiss false positives with a written reason. Stay quiet when nothing changes. Stop once bots are green on the latest commit.

## Documentation

- Keep `docs/internals/` for durable architectural decisions, their reasons, cross-component constraints and traps a maintainer could miss in the source. Most code changes need no internal docs. Omit feature walkthroughs, file or API catalogs, constants, timeouts, migration numbers and PR summaries. Use the glossary for shared vocabulary.
- Rewrite or remove outdated guidance. Add a new internal page only for a distinct, lasting need.
- In `docs/user/`, explain tasks, starting points and surprises in the product's voice. Keep implementation details, contributor tools and descriptions of UI tweaks out.
- Put maintainer setup, release and debugging runbooks in `docs/operations/` and end-user server instructions in `docs/user/`.
- Keep plans, research and scratch files outside the worktree and out of commits. Track maintainer work in its issue or project item and external proposals in Ideas discussions. The merged PR records the implementation.
