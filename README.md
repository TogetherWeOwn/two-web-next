# TWO web

[![Release](https://img.shields.io/github/v/release/TogetherWeOwn/two-web-next)](https://github.com/TogetherWeOwn/two-web-next/releases)

The Together We Own website, built for Cloudflare Workers. It replaces [two-web](https://github.com/TogetherWeOwn/two-web) (Laravel), the frozen legacy repository.

The live site at <https://togetherweown.com> is the SvelteKit (Svelte 5) app in [`web/`](web/). By default, SvelteKit serves all pages and most endpoints. Hono remains the fallback for routes switched back by an operator, some write variants and machine or operator endpoints ([ADR 0001](docs/adr/0001-sveltekit-page-renderer.md)). The Jobs Worker processes queues and scheduled tasks. Data lives in Postgres, reached through Hyperdrive in production and `DATABASE_URL` locally, with [Drizzle](https://orm.drizzle.team) migrations in `drizzle/`.

How it fits together: [docs/architecture.md](docs/architecture.md). Operations (deploy and rollback, `/up`, queues, outages): [docs/runbook.md](docs/runbook.md). Security boundaries: [docs/threat-model.md](docs/threat-model.md). Direction and non-goals: [ROADMAP.md](ROADMAP.md).

## Run locally

Use Node.js 24 and npm. From the repository root:

```sh
make setup
cp .dev.vars.example .dev.vars   # local settings only; never commit
npm run dev                      # wrangler dev on http://localhost:8787
```

Without `DATABASE_URL` sessions fall back to a per-request memory store, so every view is a guest. Point `DATABASE_URL` at a disposable Postgres 17 database only, then run `npm run db:migrate`.


## Documentation

- [Architecture](./docs/architecture.md)
- [Runbook](./docs/runbook.md)
- [Threat model](./docs/threat-model.md)
- [Database migrations](./docs/db-migrations.md)
- [Configuration](./docs/config.md)
- [Moderator and admin guide](./docs/moderator-admin-guide.md)
- [Roadmap](./ROADMAP.md)

[All docs](./docs/README.md) has the full list.

## Contributing

We have limited review capacity. Small, focused fixes are the most likely to be merged. Features need an approved discussion first.

- Read [CONTRIBUTING.md](./CONTRIBUTING.md) before you report a bug or open a pull request.
- Put feature requests in [Ideas](https://github.com/TogetherWeOwn/two-web-next/discussions/categories/ideas).
- Build from source with the [development runbook](./docs/operations/00_development.md#first-checkout). The [architecture overview](./docs/internals/01_architecture.md) explains how it works.

## License

The source code in this repository is licensed under the [BUSL-1.1 License](./LICENSE).

## Trademarks and forks

The BUSL-1.1 license applies **only to the source code**. It does not grant any rights to TWO Gaming LLC's trademarks, branding, or trade dress, including the **TWO web** name, wordmark, logos, and application icons.

If you fork, redistribute, or build on TWO web's source code:

- **Use your own branding.** Replace the TWO web name, wordmark, logos, and application icons in any public fork, redistributed build, website, package, or app store listing.
- **Be explicitly clear that your project is unofficial.** Do not use the TWO web name, wordmark, logo, or branding in your own projects without making it unmistakably clear that your project is unofficial and not affiliated with or endorsed by TWO Gaming LLC

Using our name, wordmark, logo, or branding in a way that suggests official status or affiliation is trademark infringement and unlawful. **Any project indicating or implying that it is an official version of TWO web when it is not will be pursued to the full extent of the law.**

See [TRADEMARK.md](./TRADEMARK.md) for the full trademark and branding policy.
