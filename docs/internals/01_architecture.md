# Architecture

> For maintainers. The full module map lives in [docs/architecture.md](../architecture.md); this page is the short version.

- **Renderers.** The apex is the SvelteKit app in `web/`, deployed as the Worker `two-web-next` (staging, `next.togetherweown.com`) and `two-web-next-production` (production, `togetherweown.com`). SvelteKit serves pages and endpoints. Rollback restores a recorded Worker version ([ADR 0001](../adr/0001-sveltekit-page-renderer.md)).
- **Data.** Postgres on PlanetScale (us-east-1) through the Hyperdrive binding `DB`, with the postgres.js driver and Drizzle. Member and online counts come from the bot's database through the read-only binding `BOT_DB`. `DATABASE_URL` and `BOT_DATABASE_URL` override Hyperdrive for local and CI use only.
- **Jobs.** `two-web-jobs-production` consumes the sync-event and internal-action queues, reconciles events every ten minutes and prunes daily. The web Worker produces to both queues.
- **Caches.** Counts and guest pages use isolate-local maps, most with a 60-second TTL. Steam store details are cached in Postgres (`game_steam_store_details`): game pages only read them, and the jobs Worker's ten-minute cron adds missing rows and refreshes those older than a day. Edge Workers such as `/events` can cache signed-out HTML with the Cache API. No D1, KV or R2.
- **Costs.** Workers requests and CPU, Queues, Hyperdrive and PlanetScale; wall time is mostly database round trips.
