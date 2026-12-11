# Task names match every repo built from this blueprint (fmt, lint, typecheck, test, check,
# check-changed, staged), so CI and AGENTS.md commands do not depend on the language.
SHELL := bash
.DEFAULT_GOAL := check
TEST_ARGS ?=
VITEST_ARGS ?=

# deps is what CI's setup-ci-deps action runs; setup also wires the git hooks.
# The root package (Hono Worker, jobs Worker, tooling) and web/ (the SvelteKit app)
# are separate npm packages, each with its own lockfile. .npmrc sets ignore-scripts,
# so the generated CSS is built by the npm scripts that need it, not by install.
.PHONY: deps setup fmt fmt-check lint typecheck test test-unit test-smoke test-tier0 build check check-changed staged

deps:
	npm ci --no-audit --no-fund
	npm ci --prefix web --include=dev --no-audit --no-fund

setup: deps
	git config core.hooksPath .githooks

fmt:
	npx biome format --write .

fmt-check:
	npx biome format .

lint:
	npm run lint
	node ci/check-script-paths.mjs

typecheck:
	npm run typecheck && npm run e2e:typecheck && npm --prefix web run check

# `make test TEST_ARGS=<file>` runs only those Vitest files; plain `make test` runs all three suites.
# Database suites skip unless DATABASE_URL points at the disposable test database.
test:
ifneq ($(strip $(TEST_ARGS)),)
	npm run generate:first-party
	npx vitest run $(TEST_ARGS)
else
	$(MAKE) test-unit test-smoke test-tier0
endif

test-unit:
	npm test -- $(VITEST_ARGS)

test-smoke:
	npm run test:smoke

test-tier0:
	npm run test:tier0

build:
	npm --prefix web run build && npx wrangler deploy --dry-run --outdir dist

check: fmt-check lint typecheck test

check-changed:
	bash scripts/check-changed.sh

# What the pre-commit hook runs: fast checks only.
staged: fmt-check lint
