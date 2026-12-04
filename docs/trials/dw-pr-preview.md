# Dynamic Workers PR preview trial

The pilot measures whether a single workers.dev Worker can make side-by-side reviews faster by loading exact SvelteKit PR builds from a private R2 bucket. The full isolated test site remains the release qualification path.

## Setup

- The build job bundles each exact PR head with the repository's existing SvelteKit and Wrangler toolchain. It runs without a Cloudflare credential.
- The loader executes the bundled JavaScript with networking disabled. It exposes a read-only, SHA-scoped asset service backed by the trial R2 bucket. It supplies no Postgres, Discord, queue or application credentials.
- Each SHA URL serves GET and HEAD requests. The outer Worker removes incoming credentials, restricts redirects to the preview origin, and uses a document sandbox. R2 serves the built asset bytes through a separate code path.

## Seven-day comparison window

Cloudflare account audit, 2026-11-27 19:29 UTC through 2026-12-04 19:29 UTC. The query included successful create, update and delete activity for the `ts-two-web-*` namespace, including the `ts-two-web-next-*` convention. The audit measures API-event spans. Runner wait, builds, database setup and smoke can add time outside those spans.

| Baseline | Samples | p50 | p95 |
| --- | ---: | ---: | ---: |
| Script upload or version creation to workers.dev enable | 13 | 2.51 s (0.042 min) | 5.51 s (0.092 min) |
| Asset upload session to workers.dev enable | 2 | 8.24 s (0.137 min) | 9.47 s (0.158 min) |

Five site Workers appeared in the audit. Five successful script deletions covered three names, with two teardowns on the single explicitly PR-keyed Worker. The successful sweep inspected zero remaining sites after the self-test teardown. The pilot offers a way to avoid one Worker teardown per eligible visual-only deployment, with bundle expiration as the replacement. Required release test sites still incur their own deployment and cleanup. The cohort has one explicitly PR-keyed site, so the data does not support a reliable fleet-wide average per PR. [PR-keyed deployment case](https://github.com/TogetherWeOwn/two-web-next/pull/3334) · [Sweep and self-test](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47380638734)
