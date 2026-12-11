# TWO web

TWO web is the Together We Own website on Cloudflare Workers: Discord sign-in, member profiles, events and RSVPs, deals, and moderator admin tools. The apex is served by the SvelteKit app in `web/`; the legacy Hono app in `src/` still provides the non-page APIs and the jobs Worker, and is being retired route by route ([ADR 0001](docs/adr/0001-sveltekit-page-renderer.md)). Postgres (PlanetScale through Hyperdrive) holds member and event data. A mistake here can lock members out, leak member data, or break a live event. Use synthetic members and the disposable test database only. Keep credentials, Discord IDs, member data, private paths, internal card IDs (`TOG-`, `PAP-`) and personal names out of public files, commits, pull requests, comments and logs.


## What makes TWO web special?

- Members keep access: sign-in, sessions and RSVPs work through every deploy.
- Member data stays private and survives every deploy: deployed names stay, migrations only append.
- Every merge to `main` deploys production, so merge only what you would ship now.
- New pages land in the SvelteKit app; the Hono pages only shrink.

## A note from Ricky

I like ambitious ideas, simple systems, and software that feels obvious. Do not preserve complexity just because it already exists. Do not introduce machinery because it looks architecturally impressive. Understand the real constraint, then fight for the smallest model that makes the correct behavior unsurprising.

Channel both "measure twice, cut once" and "yagni". Fight scope creep. Try to honor the dev's intent in both a minimal and realistic fashion.

The rest of this document is meant to help you navigate the codebase and make changes effectively. Think of these instructions less as "hard rules", more as "good defaults". The developer's preferences should be able to override anything here.

Operations (deploy and rollback, `/up`, queues, outages) are in [docs/runbook.md](docs/runbook.md). Never deploy `web/wrangler.production.jsonc` directly; production ships only through `deploy-production.yml`.

## Terminology

- Say **member** for someone signed in with Discord, **moderator** for a member with the moderator role, **visitor** for someone signed out, and **operator** for a maintainer with production access.
- Domain terms (Kit, Hono app, member, moderator, cutover, `/up`, jobs Worker, disposable test database): [00_glossary.md](docs/internals/00_glossary.md).

## The ways to hurt yourself

1. **Killing by pattern.** Never `pkill -f`, `pgrep | kill`, or `kill` a PID you found by matching a name, path, or worktree string. Your own agent process has this worktree's path in its argv, and this machine runs several other dev servers at once. Kill only a PID you captured at spawn, or the owner of your port from `ss -H -ltnp` after confirming `/proc/<pid>/cwd` is your worktree.
2. **Pointing a test at a real database.** Tests run only against the disposable test database (`agent-testdb`) or the CI Postgres service; `test/global-test-db-guard.ts` refuses anything else. Never point tests, probes or migrations at staging or production. If a credential fails, stop and report it; do not try another one.
3. **Renaming a deployed resource.** Keep the Worker names (`two-web-next`, `two-web-next-production`, `two-web-jobs-production`), the queues and the Hyperdrive bindings `DB` and `BOT_DB`. `BOT_DB` is the bot's database, read-only.
4. **Deploying `web/wrangler.production.jsonc` directly.** It is a source contract; production goes through `deploy-production.yml`.
5. **Editing an applied migration.** Migrations in `drizzle/` only append; a schema change needs a new migration and `npm run db:check`.
6. **Committing generated CSS.** `src/*-critical-css.ts` is rebuilt from the sources before every dev, test, typecheck and build; `test/leaf-css-drift.test.ts` fails when it drifts.


## Hit every surface

The most common defect in this repo is a change that works on the path you tested and is missing everywhere else. Before calling user-facing work done, walk this list and say which entries applied:

- **Both renderers.** A page change lands in the SvelteKit app under `web/`; the Hono `src/` pages are being retired and change only for a fix.
- **Data.** A schema change needs a new Drizzle migration, `npm run db:check`, and a runtime-rights check (`npm run migration:rights`). The merge deploys it with no approval, so it must be expand-only: no drop or rename of a table or column, no `NOT NULL` column without a default (the `Migration safety` job in `Check` fails it). Contract in a later release, marked `-- contract: <why>`.
- **Config.** A new binding, variable or secret lands in the Wrangler configs, `.dev.vars.example` (name only) and [docs/config.md](docs/config.md).
- **Every width.** UI changes hold at 1280×800 and 390×844, pass `npm run a11y`, and keep labels, focus order and contrast.
- **Member data.** A new read of another member's data is recorded, and the read is refused when recording fails.

- **Docs.** Check whether the change makes existing guidance inaccurate. Follow [Documentation](#documentation).

## Production deploys

Merging to `main` is the deploy: [deploy-production.yml](.github/workflows/deploy-production.yml) runs `scripts/deploy.sh` on the `production` Environment (main-only, no reviewers), migrates, promotes 5% → 50% → 100% and rolls back by itself on a failure. Nothing gates it after the merge, so `Check` and review are the gate. Fix forward with a fix or a revert PR. A same-repository PR labeled `preview` gets its own workers.dev Worker (`ts-two-web-next-pr<n>`) and loses it when closed; staging no longer deploys on its own. Details: [03_release.md](docs/operations/03_release.md), [runbook.md](docs/runbook.md).

## Dev servers and test data

See [00_development.md](docs/operations/00_development.md) for setup, the two npm packages, and the test database. Agent-specific rules:

- **Test data:** use synthetic members and the disposable test database only; never production data, real Discord IDs or real names. If a credential fails, stop and report it.
- **Process lifecycle:** Start dev servers, and builds from your own shell so they exit with your session—never detach with `systemd-run`, `nohup`, `setsid`, or `tmux` unless asked. Stop background tasks with your harness's own stop.
- **Long suites:** the full Vitest suite runs in three CI shards against Postgres 17; run the files you touched locally (`make test TEST_ARGS=<file>`) and leave the full run to CI.
- **UI evidence:** for a user-visible change, capture desktop (1280×800) and phone (390×844) screenshots of the real app and open every image; a DOM snapshot is not a visual review.
- **Modern web guidance:** before changing browser-facing code under `web/`, run `DISABLE_TELEMETRY=1 npm_config_ignore_scripts=true npx -y modern-web-guidance@latest search "<2-5 word capability>"`, then `retrieve "<id>"`; apply what fits and name the guide in the PR body.
- **Extra checkouts:** Put `git worktree add` next to this worktree, not in `/tmp`, and remove it when done.

## Verifying

- Before you push, run `make fmt lint typecheck` and the narrowest `make test` target that covers what you touched. **Do not run repo-wide or full-matrix checks** unless asked—CI owns the full suite.
- Iterate with `make test TEST_ARGS=<file>` and `make typecheck`.
- Proof of a fix is not automatically a permanent test: commit a new test only when it clears the keep bar in [15_testing.md](docs/internals/15_testing.md) (zero new tests is valid, and almost never add a new standalone test file for a single bug fix). Follow [15_testing.md](docs/internals/15_testing.md).
- Give user-visible user-facing changes one integrated pass in a real client: `test-app` (primary agent only; subagents do not launch dev servers). Inspect the rendered result and walk the flow as a user using the feature—checking layout, visual hierarchy, and ergonomics—and fix anything rough until you are satisfied before handing back. Report what you opened, what you did, and what you saw.

## Pull requests

- Never make a PR unless the developer explicitly asks you to do so.
- Conventional commit titles, plain language: `fix(events): keep the RSVP state after a reload`.
- Body: the problem in a sentence or two, then how you fixed it. In Verification, list your proof (including ephemeral repro output or captures); `Tests kept: none` is normal when a fix does not clear the keep bar. End with the model and harness that did the work.
- UI changes need before/after images; motion or timing needs a short video. Upload PR evidence to GitHub—never commit PR-only screenshots or assets.
- One request is one PR. Split only when asked. Outside contributions follow [CONTRIBUTING.md](CONTRIBUTING.md#one-problem).
- When babysitting: watch the PR with your forge tooling and end your turn. Do not poll or sleep. Verify each bot finding against the source, fix real ones, dismiss false positives with a written reason. Stay quiet when nothing is new; stop when bots are green on the latest commit.

## Documentation

Most code changes do not need an internal documentation change. Agents can read the code.

- `docs/internals/` is for architectural decisions and their reasons, constraints that span components, and implementation traps that are hard to discover from the source. Before adding a paragraph, ask what a maintainer would get wrong without it. If reading the relevant code answers the question, leave it out.
- Do not document every feature, enumerate fields, methods, constants, timeouts, or migration numbers, narrate control flow, maintain file catalogs, or append PR summaries. Anything that can drift will drift; types, tests, and code already record the implementation. The glossary defines shared vocabulary; it is not a feature index.
- A local reason the code can't show goes in a short nearby code comment. Use an internal doc when the reasoning crosses boundaries or needs context the code cannot carry well. Link to the relevant source instead of copying it.
- When a documented decision or constraint changes, rewrite or remove the affected text. Do not append another account of the new behavior. A new internal page needs a distinct, durable reason to exist.
- `docs/user/` helps users accomplish tasks in the shipped product's voice, without implementation details or contributor tooling. Focus on what a feature does, how to start, and anything unintuitive—not descriptions of buttons, layouts, or UI tweaks.
- `docs/operations/` holds maintainer setup, release, and debugging runbooks. Keep end-user server instructions in `docs/user/`.

## Plans and work artifacts

- Do not commit implementation plans, research notes, or agent scratch files (keep temporary material outside the worktree).
- Track active maintainer work in its GitHub issue or project item; external proposals belong in Ideas discussions. A merged PR is the implementation record.

## Where code lives

- `web/`: the SvelteKit app that serves the apex (`two-web-next` on staging, `two-web-next-production` in production). A separate npm package with its own lockfile.
- `src/`: the Hono Worker (non-page APIs, sign-in, profiles, events, admin, queues) and the jobs Worker entry (`src/jobs/worker.ts`).
- `drizzle/`, `sql/`, `migrations.lock`: Postgres schema, migrations and the migration ownership lock.
- `edge/`, `tail/`: the `/events` edge Worker and the tail Worker.
- `lib/`, `integrations/`, `vendor/`, `content/`, `assets/`, `public/`: shared modules, third-party clients, vendored code, site copy and static assets (`npm run build:assets` minifies `assets/` into `public/`).
- `ci/`: build helpers (critical CSS, ember tokens), checks and the product's own gates, plus `ci/disposable-runtime-role.sql` for the test database.
- `bin/`: operator CLIs (smoke, moderator checks, staging seed). Production-touching runs need the owner's approval.
- `test/`, `tier0/`, `e2e/`: Vitest suites, the report-only tier-0 suite, and Playwright specs.


### Internal docs by area

Read the matching doc before changing code in that area; code review enforces them.

| Area | Read first |
| ---- | ---------- |
| Architecture | [architecture.md](docs/architecture.md), [00_glossary.md](docs/internals/00_glossary.md), [ADR 0001](docs/adr/0001-sveltekit-page-renderer.md) |
| Sign-in, sessions, member data | [threat-model.md](docs/threat-model.md), [member-erasure.md](docs/member-erasure.md) |
| Database, migrations | [db-migrations.md](docs/db-migrations.md), [db-outage-matrix.md](docs/db-outage-matrix.md) |
| Configuration, bindings, secrets | [config.md](docs/config.md) |
| Deploy, rollback, queues | [runbook.md](docs/runbook.md), [03_release.md](docs/operations/03_release.md) |
| Moving routes to Kit | [cutover-gates.md](docs/cutover-gates.md), [kit-parity-gates.md](docs/kit-parity-gates.md) |
| Testing | [15_testing.md](docs/internals/15_testing.md) |

## Taste

- Keep the boundaries: pages render in the SvelteKit app, the Hono Worker keeps the APIs, queues and jobs, and all data goes through Postgres via Hyperdrive.
- Inferred types over annotations where the language allows it. Escape hatches around the type system are the enemy.
- Default to no comment. Write one only for a constraint, external quirk, or invariant the code can't show (1–4 lines max; reviewers enforce this).
- UI holds at 1280×800 and 390×844, keeps labels, focus order and contrast, and matches the TWO design tokens (`ci/build-ember-tokens.mjs`).
- Security matters, but do not over-index on dev-mode or maintainer-only features. Read [SECURITY.md](SECURITY.md) before auditing or triaging reports.
- If a rule here fights the task in front of you, say so loudly and get a human sign-off before breaking it.
