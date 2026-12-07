# TWO web docs

- [Using the TWO website](./user/README.md)
- [Moderator and admin guide](./moderator-admin-guide.md)
- [FAQ](./user/faq.md)

---

## Working on TWO web

Start with the [development runbook](./operations/00_development.md),
[contribution policy](../CONTRIBUTING.md), and [trademark policy](../TRADEMARK.md).

Internal docs preserve architectural decisions, trust boundaries, conventions, and cross-cutting
traps that the source alone does not explain. Most code changes do not need an internal
documentation update. Follow the [documentation rules](../AGENTS.md#documentation) before adding
anything.

### Internals (in reading order)

- [00 · Glossary](./internals/00_glossary.md)
- [01 · Architecture](./internals/01_architecture.md)
- [15 · Testing](./internals/15_testing.md)
- [17 · Scripts](./internals/17_scripts.md)

Detailed design: [architecture](./architecture.md), [threat model](./threat-model.md), [database migrations](./db-migrations.md), [configuration](./config.md), [ADR 0001: SvelteKit page renderer](./adr/0001-sveltekit-page-renderer.md), [cutover gates](./cutover-gates.md).

### Runbooks

- [00 · Development and local builds](./operations/00_development.md)
- [03 · Release](./operations/03_release.md)
- [Runbook: deploy, rollback, `/up`, queues, outages](./runbook.md)
- [Alerts](./runbook-alerts.md) and [logs](./runbook-logs.md)
- [Database outage matrix](./db-outage-matrix.md)
- [Queue re-drive](./queue-redrive-runbook.md)
- [Member erasure](./member-erasure.md)
