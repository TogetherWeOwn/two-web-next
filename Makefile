SHELL := bash
.DEFAULT_GOAL := check
TEST_ARGS ?=
VITEST_ARGS ?=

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
	node ci/check-no-hono.mjs
	npm run lint
	node ci/check-script-paths.mjs
	node ci/check-events-badge-layout.mjs

typecheck:
	npm run typecheck && npm run e2e:typecheck && npm --prefix web run check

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
	npm run test:deploy-checks
	npm run test:cutover-evidence

test-tier0:
	npm run test:tier0

build:
	npm --prefix web run build && npx wrangler deploy --dry-run --outdir dist

check: fmt-check lint typecheck test

check-changed:
	bash scripts/check-changed.sh

staged: fmt-check lint
