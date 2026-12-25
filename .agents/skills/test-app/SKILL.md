---
name: test-app
description: Run the TWO website locally and verify a change in a real browser.
---

If the [verify-two-web map](../verify-two-web/features/README.md) lists the flow, use that skill instead.

After `make setup`, work from the repository root.

1. If `.dev.vars` is missing, copy `.dev.vars.example` to `.dev.vars`. Use local values only.
2. For signed-in or event pages, set `DATABASE_URL` in `.dev.vars` and the shell to a disposable Postgres 17 database. Run `npm run db:migrate`.
3. Run `npm run dev`. It builds SvelteKit and starts local Wrangler with `wrangler.local.jsonc`. Open `http://localhost:8787`. The host guard answers 404 on `127.0.0.1`.
4. Restart `npm run dev` after edits to rebuild the pages and assets. For changes under `web/`, also run `npm --prefix web run check`.

Avoid `web/wrangler.jsonc` for local tests because the preview Worker reads staging data.

Walk the changed flow as a member would, at desktop (1280×800) and phone (390×844) widths, and open every screenshot you take. Stop any process you started.

Never point the app at staging or production data.
