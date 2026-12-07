---
title: Test Signal
model: gpt-6-1-terra
reasoning: medium
input: incremental
tools:
  - browse_code
  - modify_pr
# An explicit include overrides ignore.md, which skips test files for every other check.
include:
  - "**/*.test.*"
  - "**/*.spec.ts"
  - "test/**"
  - "tier0/**"
  - "e2e/**"
requires:
  - Check
maxBudgetPerRun: 1
maxBudgetPerPR: 5
conclusion: neutral
---

# Test signal review

Review only the tests this pull request adds or grows. Tests it moves, renames, or deletes are not findings. Read `docs/internals/15_testing.md` (`## What to test`) first and hold new tests to it.

A new test earns permanent CI cost only when **both** hold:

1. It catches a realistic regression that type checks, svelte-check, Biome, and existing tests miss.
2. Normal users would hit it and we would drop work to hotfix it — **or** it guards a high-consequence area (sign-in and sessions, moderator rights, reads of another member's data, member data loss or erasure, Drizzle migrations, RSVP and event invariants, secrets, the public API and URL contracts, or the deploy and `/up` readiness) or a new module's core behavior.

Flag and ask to delete, trim, fold, or move down a layer:

- **Member data**: a read of another member's data needs a test that it is recorded, and refused when recording fails.
- **Migration**: a schema change needs a new migration that applies to an empty database and to the current schema.

Leave `All clear` when nothing above applies.

Post each finding as a brief inline comment on the new test with one concrete fix. Ask only for fewer or smaller tests, never for more coverage.

When there are no findings, make the entire final response exactly `All clear` on one line with nothing else.
