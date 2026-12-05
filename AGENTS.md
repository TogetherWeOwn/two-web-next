# AGENTS.md

Guidance for human and AI contributors.

## Production facts

Ground truth for measuring, optimizing or changing infra in this repo. Read this before any climb, cost/perf work or deploy change. Each fact cites the file and line on `main` it comes from; `t3-prodfacts` (server, hourly + before every climb/codepass) fails when a cited snippet no longer matches. If you change a cited config, update the fact in the same PR.

- **Hosting/runtime:** production is the Cloudflare Worker `two-web-next-production` on the apex custom domain, smart-placed in AWS us-east-1 beside the database. [`wrangler.jsonc:73`] `"name": "two-web-next-production"` [`wrangler.jsonc:85`] `"pattern": "togetherweown.com", "custom_domain": true` [`wrangler.jsonc:76`] `"placement": { "region": "aws:us-east-1" }`
- **Live renderer:** the apex serves the SvelteKit app in `web/` (Kit), not the Hono `src/worker.ts` documents; Kit reaches production only through explicit cutover modes. (observed 2026-11-30: `curl -I https://togetherweown.com/` returned `x-two-renderer: kit` and `x-sveltekit-page: true`) [`.github/workflows/deploy-production.yml:21`] `- kit` [`.github/workflows/deploy-production.yml:26`] `- catalog`
- **Database:** production uses PostgreSQL on PlanetScale (us-east-1) through Hyperdrive binding `DB`, via the `postgres` (postgres.js) driver and Drizzle. [`wrangler.jsonc:75`] `production PlanetScale Hyperdrives in us-east-1` [`wrangler.jsonc:105`] `{ "binding": "DB",` [`package.json:120`] `"postgres": "^4.1.1"`
- **Bot database:** member/online counts are read from the bot's Postgres through a second read-only Hyperdrive binding `BOT_DB`. [`wrangler.jsonc:103`] `read-only bot-reader Hyperdrive binding` [`wrangler.jsonc:106`] `{ "binding": "BOT_DB",`
- **Dev/test-only DB path:** `DATABASE_URL` / `BOT_DATABASE_URL` override Hyperdrive and are for local, CI and bench use only; production sets neither. [`src/db/connection.ts:8`] `return env.DATABASE_URL || env.DB?.connectionString;`
- **No D1/KV/R2:** no Worker config declares D1, KV or R2; never measure D1 or KV costs for this repo. [`wrangler.jsonc`] !`d1_databases` [`wrangler.jsonc`] !`kv_namespaces` [`wrangler.jsonc`] !`r2_buckets` [`web/wrangler.production.jsonc`] !`d1_databases` [`wrangler.jobs.jsonc`] !`d1_databases`
- **Caches:** the app data caches are isolate-local in-memory maps with a 60 s TTL. Each isolate miss pays the full Postgres round trips. When enabled, the separate `/events` Worker uses the Cloudflare Cache API for signed-out HTML until the original render deadline, and the optional privacy Worker caches only the anonymous Kit document for five minutes after the route is attached. [`src/counts.ts:28`] `COUNTS_CACHE_TTL_MS = 60_000` [`edge/events-worker.ts`] `caches.open("two-events-html")` [`src/privacy-edge-cache.ts:4`] `public, max-age=300`
- **Privacy route:** the protected attach operation uses the visitor-local Worker `two-web-privacy-edge-production` on exact HTTPS `/privacy`. It calls the serving apex Worker’s `PrivacyEdge` entrypoint and uses normal app routing for bypass requests. [`edge/wrangler.privacy.jsonc:2`] `"name": "two-web-privacy-edge-production"` [`edge/wrangler.privacy.jsonc:7`] `"pattern": "https://togetherweown.com/privacy"`
- **Queues/crons:** `two-web-jobs-production` owns both production queue consumers and both crons after the December 4 handoff. The Web Worker continues to produce queue messages. [`wrangler.jsonc:96`] `"queue": "two-web-next-production-sync-event"` [`wrangler.jobs.jsonc:120`] `"name": "two-web-jobs-production"` [`wrangler.jobs.jsonc:135`] `"crons": ["*/10 * * * *", "0 0 * * *"]`
- **Jobs telemetry:** the production Jobs config persists Workers Logs, including invocation logs, at 50% head sampling. Automatic Workers Traces stay disabled because Discord URL paths can contain member and DM channel IDs. [`wrangler.jobs.jsonc:187`] `"head_sampling_rate": 0.5` [`wrangler.jobs.jsonc:188`] `"invocation_logs": true` [`wrangler.jobs.jsonc:189`] `"persist": true` [`wrangler.jobs.jsonc:191`] `"traces": { "enabled": false }`
- **Where costs come from:** Workers requests/CPU, Queues, Hyperdrive and PlanetScale Postgres; wall time is mostly waiting on database round trips, not CPU. [`wrangler.jsonc:13`] `every statement is a Hyperdrive round trip`
- **Deploy path:** `deploy-production.yml` attempts automatic promotion after a successful `e2e-staging` run and on a daily schedule. It also accepts manual dispatch. Ordinary mode uploads the root Hono bundle only if the production homepage renderer check passes in preflight and under the mutation lock. Kit responses and failed checks stop ordinary promotion. Kit releases use explicit staged cutover modes. Automatic runs skip while the repo variable `PRODUCTION_AUTO_PROMOTE_DISABLED` is `true`. Resolver skips report the reason in the preflight outputs, a run summary and an Actions warning. [`.github/workflows/deploy-production.yml:64`] `workflows: [e2e-staging]` [`.github/workflows/deploy-production.yml:203`] `github.event.workflow_run.conclusion == 'success'` [`.github/workflows/deploy-production.yml:67`] `cron: "17 14 * * *"` [`.github/workflows/deploy-production.yml:269`] `run: node ci/production-deploy-gate.mjs --ordinary-renderer` [`.github/workflows/deploy-production.yml:717`] `run: node workflow-tip/ci/production-deploy-gate.mjs --ordinary-renderer` [`.github/workflows/deploy-production.yml:744`] `npx wrangler versions upload --env production` [`ci/resolve-promotion-sha.mjs:202`] `process.env.PRODUCTION_AUTO_PROMOTE_DISABLED === "true" &&` [`ci/resolve-promotion-sha.mjs:259`] `::warning title=Production not promoted::`
- **Environments:** staging is Worker `two-web-next` on `next.togetherweown.com` (Kit, `web/wrangler.staging.jsonc`, PlanetScale staging branch), deployed after green CI on main; production is `two-web-next-production` on the apex. [`.github/workflows/deploy.yml:16`] `workflows: [ci]` [`.github/workflows/deploy.yml:249`] `npx wrangler deploy --config web/wrangler.staging.jsonc` [`web/wrangler.staging.jsonc:14`] `"pattern": "next.togetherweown.com"`
- **Frozen/legacy:** Neon is retired (staging moved to PlanetScale); `web/wrangler.production.jsonc` is a source contract that is never deployed directly. [`wrangler.jsonc:14`] `beside the retired Neon branch` [`web/wrangler.production.jsonc:1`] `Never deploy with`

## What this repo is

`two-web-next` is the Together We Own website on Cloudflare Workers: the live apex is the SvelteKit app in `web/`, and the legacy Hono app in `src/` is being removed. TypeScript, Drizzle + Postgres, server-rendered HTML with plain JavaScript islands. It handles Discord sign-in, member profiles, event data, and moderator admin tools. A mistake here can lock members out, leak member data, or break a production deploy.

## Read first

1. [CONTRIBUTING.md](CONTRIBUTING.md) for the pull request contract and the release flow.
2. [README.md](README.md) for the stack, local setup, and the safe-test rules.
3. [.github/pull_request_template.md](.github/pull_request_template.md) for the PR body you must fill in.

## The contract

- Work on a branch and open a PR. Never push to `main`.
- Run `scripts/install-hooks.sh` before the first push from a clone. Fix a failing
  pre-push check before retrying. Do not use `git push --no-verify` or override
  `core.hooksPath` to bypass the gate.
- Name branches `type/short-slug`, for example `fix/sudo-window`.
- The workspace may hand you a local branch named after a tracker card; keep committing to it, never publish that name, push `git push origin HEAD:refs/heads/<type>/<short-slug>` and open the PR from that ref.
- Squash-merge only. One PR is one logical change.
- Title the PR with a Conventional Commits header: `type(scope): summary`, at most 100 characters, no trailing period. Release automation reads it.
- Use the PR template, in short, active sentences. Fill in Linked Issues, Verification and Attestation; the rest is optional.
- PRs follow the org contract in `TogetherWeOwn/.github` CONTRIBUTING + this repo's overrides; use this repo's PR template, which replaces the org template; its Attestation section is mandatory.
- Keep references public-safe. No internal card IDs (`TOG-`, `PAP-`), private URLs, tokens, or secrets in any title, body, commit, comment, or branch name. Link public GitHub issues with `Closes #123`.
- Report the tests you ran. Never claim a green run you did not see.
- Address every review finding, or reply with why it does not apply.
- Credit the contributors whose work you build on.
- Never commit `.dev.vars`, secrets, or `node_modules/`. Use variable names in docs, never values.
- Read [CONSTRAINTS.md](CONSTRAINTS.md) before writing code. Do not weaken it to make a change pass.
- Done means merged. Do not leave an orphan PR open: merge it, or close it with a note naming its replacement.

## Models and effort

T3 Code selects the provider, model and effort through the project default,
thread selection or delegated reviewer target. Keep model overrides out of role
frontmatter, settings, environment defaults and hooks. `CLAUDE.md` imports this file.

- Use `gpt-6.2-sol` at `high` for routine implementation, or `xhigh` with a reason
  in the brief. Verify the picker's model label and available effort options.
- Use `claude-opus-5-5` at `medium` for design or difficult work such as auth,
  crypto, concurrency and debugging. It is also the default reviewer for a GPT
  author. Use `high` or `xhigh` only when the task warrants it and record the
  reason in the brief. Specify effort explicitly when selecting Opus. For a
  Claude author, use `gpt-6.2-sol` at `high` for independent review.
- Never use `max`, `ultra` or `ultrathink` effort.

The owner manages T3 Settings and answers owner-routed approval prompts in the
thread. Agents select models for their tasks and handle technical decisions,
staging and releases within their authority. Ask the owner about spending beyond
existing budgets, permanent member data deletion, shutdown of a member-facing
service, or legal, terms or privacy decisions.

## Review and release

Apply the PR's [risk tier](CONTRIBUTING.md#review-by-risk-tier) to its exact head.
T2 uses a self-check, T1 requires one independent cross-model review, and T0
requires two independent cross-model reviews in parallel, including one focused on
security. Required hosted checks apply to every tier. The author resolves
findings and verifies promotion-path routing before the pinned squash merge.
Technical PR work proceeds without an owner decision.

The [release gate](CONTRIBUTING.md#production-release-gate) requires a separate
task, passing exact-candidate CI, staging checks and smoke, a verified backup
before data or schema changes, and written rollback rehearsed where supported. Resolve
recovery blockers and obtain explicit independent approval before protected
execution. For release review use `claude-opus-5-5` at `high` for a GPT author
or `gpt-6.2-sol` at `high` for a Claude author. Watch health and errors for at
least 30 minutes, roll back through the protected path on regression, and log the outcome.

## Commands

Use Node 22.23.0+ on the 22.x line, or 24+ (CI uses Node 24).

The commands below are a tooling reference, not permission for agents to run local CI. For AI contributors, full suites and CI gates run only on GitHub Actions for the exact PR head. Push to the PR branch and keep the PR draft while incomplete. Record exact-head Actions run/job links and conclusions; local output never replaces that evidence. Neither a delegated builder nor its caller may run a local full suite or CI mirror, including in Boat or a fallback.

Agent local test execution is limited to an authorized focused reproduction of one failing test or crate, never a suite split into multiple commands. Any heavy build for that reproduction must use the guarded `boat` PATH wrapper with approved source-only export, sizing/budget controls, `--no-env`, and verified cleanup; never bypass it or fall back to a heavy raw-host run. If that path is unavailable, defer to Actions or route the actual prerequisite. Report any focused reproduction separately as diagnostic evidence.

```sh
npm ci --include=dev
cp .dev.vars.example .dev.vars   # local settings only; never commit
npm run dev                      # wrangler dev
npm run format                   # formatting only
npm run lint                     # read-only Biome gate
npm run typecheck                # tsc for src and ci
npm test                         # Vitest
npm run build:assets             # regenerate minified public/ from assets/ after editing a source
npm run check                    # lint + types + config drift + tests + smoke
npx wrangler deploy --dry-run --outdir dist   # bundle check, no deploy
```

Run tests only against the disposable test database or local fixtures described in the README, with `DATABASE_URL` set to that URL. Apply migrations with `npm run db:migrate` and validate history with `npm run db:check`. Never point tests, probes, or migrations at a production or staging database. If a credential fails, stop and report it. Do not try another one.

Human contributors can reproduce CI's Vitest gates with disposable Postgres 17 containers using `bin/local-ci.sh`. This local tooling does not authorize agent full-suite or CI-mirror execution. For the agent Actions workflow and the separate human local workflow, see "Verify a change before opening a PR" in [CONTRIBUTING.md](CONTRIBUTING.md).

## UI changes

A user-visible change to a page, component, CSS, typography, navigation, form, or responsive layout follows this loop. AI contributors apply `frontend-ui-engineering`, then `product-ui-design-loop`, and add `frontend-design` for a new visual direction, whenever those skills are available to them.

1. Write a short design contract before substantial work: audience, screen job, primary action, real content, two or three references (or stated assumptions), layout, typography, tokens, responsive behavior, required states, non-goals.
2. Build in the stack the route already uses: server-rendered HTML for the current site, Svelte 5 and SvelteKit under `web/`. Do not add a framework because a generator returned one.
3. Render the real app against local fixtures. Capture desktop (1280×800) and mobile (390×844) screenshots, plus each required state, and open every image. A DOM or accessibility snapshot is not a visual review.
4. Run the existing gates (AI contributors use exact-head GitHub Actions, not local gate commands): `npm run a11y`, `npm run lighthouse`, `npm run lighthouse:quality`, and the visual specs in [docs/visual-regression.md](docs/visual-regression.md). These gates cover the Hono site only: for a `web/` change, the screenshots from step 3 are the visual evidence, and the PR body says the Hono gates did not exercise the Kit route. The visual specs compare reliably only in CI (`browser-smoke` on the pinned runner); accept an intentional diff only through the failure artifact and `node ci/visual-accept.mjs`. Meet each threshold by improving the UI. Loosening any threshold (lowering a score floor, raising a time or pixel budget, adding `skipAudits`), masking more of a page, or regenerating baselines wholesale needs its own PR with a justification.
5. Put the evidence in the PR body: the contract, reference links, before/after screenshots at both widths, the commands you ran, and each intentional baseline change. Report only what you opened or ran.

## Modern web platform guidance

Before writing or changing browser-facing code in the SvelteKit app under `web/` (`.svelte` components, CSS and Tailwind, HTML, client-side TypeScript), consult Modern Web Guidance. It covers current HTML, CSS and DOM APIs, accessibility, forms and performance. Skip it for server-only code (`+page.server.ts` and `+server.ts` data handling, Drizzle, Workers jobs) and for the Hono site under `src/`, which the Kit app is replacing.

1. If your agent harness provides the `modern-web-guidance` skill, use it. Otherwise use Node 22 or later.
   Run `DISABLE_TELEMETRY=1 npm_config_ignore_scripts=true npx -y modern-web-guidance@latest search "<2-5 word capability>"`, then
   `DISABLE_TELEMETRY=1 npm_config_ignore_scripts=true npx -y modern-web-guidance@latest retrieve "<id>"`.
   Search one capability at a time (for example `"light dismiss dialog"`), without framework or app names.
2. Apply only the retrieved guidance that fits the task. Keep existing behavior, copy, design tokens and
   the stack the route already uses; record any guide you followed in the PR body.
3. The guidance never overrides [CONSTRAINTS.md](CONSTRAINTS.md), this file, or a project decision. If they
   conflict, follow the project and note the conflict in the PR.

## Definition of done

- Behavior matches the request.
- Tests and the `npm run check` gates pass on GitHub Actions for the exact PR head, with run/job links recorded. AI contributors do not run local full suites or CI mirrors; local focused reproduction is diagnostic only. Human local verification follows CONTRIBUTING.md.
- A UI change carries the evidence listed under UI changes.
- `ci-ok`, `gitleaks`, `e2e-ok`, `pr-lint` and the other [required checks](CONTRIBUTING.md#branch-protection-and-required-checks) are green on the exact head SHA that merges. Complete the repository's independent review for the declared tier.
- Every review finding is fixed, or answered with evidence.
- Follow [CONTRIBUTING.md](CONTRIBUTING.md#merge-and-production-staging-evidence) to verify exact-head promotion-path routing. Obtain fresh review for changed content or review context.
- Pin the squash merge to the reviewed head and record the reviewed head and resulting squash SHA. Production release requires separate exact-SHA qualification and approval.
- The PR is squash-merged, and the docs it made stale are updated.
