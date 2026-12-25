# Glossary

- **Kit**: the SvelteKit app in `web/` that serves the apex.
- **Web Worker**: `src/worker.ts` sends HTTP requests to the SvelteKit adapter.
- **Member**: someone signed in with Discord who joined the TWO server.
- **Moderator**: a member whose Discord role ID is on the moderator allowlist.
- **Cutover**: the switch from the former web app to SvelteKit ([docs/cutover-gates.md](../cutover-gates.md)).
- **`/up`**: the readiness endpoint; 503 when the database, schema or a required secret is missing.
- **Jobs Worker**: `two-web-jobs-production`, the queue consumer and scheduler.
- **Disposable test database**: `agent-testdb` locally, the Postgres service in CI; the only databases tests may touch.
