---
name: test-app
description: Run the TWO website locally and verify a change in a real browser.
---

For the Kit Game Picker and calendar journeys, use [verify-two-web](../verify-two-web/SKILL.md). It runs Chromium locally without a database.

For the legacy Hono Worker, start at the repository root after `make setup`.

```sh
cp .dev.vars.example .dev.vars   # if missing; local values only
npm run dev                      # Hono Worker on http://localhost:8787
```

For a change under `web/`, also run `npm --prefix web run build` and `npm --prefix web run check`. Do not use `web/wrangler.jsonc` (the Kit preview Worker) for testing: it reads staging data. Use a disposable Postgres database for signed-in flows; without `DATABASE_URL` every view is a guest.

Walk the changed flow as a member would, at desktop (1280×800) and phone (390×844) widths, and open every screenshot you take. Stop any process you started.

Report what you opened, what you did, and what you saw. Never point the app at staging or production data.
