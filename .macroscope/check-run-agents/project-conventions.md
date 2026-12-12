---
title: TWO web Conventions
model: gpt-6-1-sol
reasoning: low
input: incremental
tools:
  - browse_code
  - modify_pr
include:
  - "src/**"
  - "web/src/**"
  - "edge/**"
  - "tail/**"
  - "lib/**"
  - "integrations/**"
  - "drizzle/**"
  - "sql/**"
  - "ci/**"
  - "bin/**"
exclude:
  - "**/*.test.*"
  - "test/**"
  - "tier0/**"
  - "e2e/**"
requires:
  - Check
maxBudgetPerRun: 5
maxBudgetPerPR: 25
conclusion: neutral
showToolCalls: true
---

# TWO web conventions review

- Check Worker names, queues and Hyperdrive bindings in operator commands against the deployed configuration.
- `BOT_DB` is read-only; nothing writes to the bot's database.
- Logs, errors, fixtures and test data hold no credentials, real Discord IDs, member data or internal card IDs.
- New page work lands in the SvelteKit app under `web/`, not in the Hono `src/` pages.
