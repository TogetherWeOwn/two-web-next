---
name: test-app
description: Run the TWO website locally and verify a change in a real browser.
---

If the [verify-two-web map](../verify-two-web/features/README.md) lists the flow, use that skill instead.

For the legacy Hono Worker, start at the repository root after `make setup`.

```sh
cp .dev.vars.example .dev.vars   # if missing; local values only
npm run dev                      # Hono Worker on http://localhost:8787
```

For a change under `web/`, also run `npm --prefix web run build` and `npm --prefix web run check`. Do not use `web/wrangler.jsonc` (the Kit preview Worker) for testing: it reads staging data. For signed-in or event pages, set `DATABASE_URL` in `.dev.vars` and the shell to a disposable Postgres 17 database, then run `npm run db:migrate`. Open `localhost`; the host guard answers 404 on `127.0.0.1`.

Walk the changed flow as a member would, at desktop (1280×800) and phone (390×844) widths, and open every screenshot you take. Stop any process you started.

Report what you opened, what you did, and what you saw. Never point the app at staging or production data.
