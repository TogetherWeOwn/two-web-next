# Dynamic Workers PR preview trial

**Decision — Drop.** A single workers.dev Worker loaded all five exact SvelteKit PR builds. Four PR-specific routes failed, and the fifth rendered its page shell with client interactions disabled. Publishing saved a median of 5.03 seconds against the two comparable asset-bearing deployments. Full isolated test sites cover the changed behavior and provide release qualification.

## Setup

- The build job bundles each exact PR head with the repository's existing SvelteKit and Wrangler toolchain. It runs without a Cloudflare credential.
- The loader executes the bundled JavaScript with networking disabled. It exposes a read-only, SHA-scoped asset service backed by the trial R2 bucket. It supplies no Postgres, Discord, queue or application credentials.
- Each SHA URL serves GET and HEAD requests. The outer Worker removes incoming credentials, restricts redirects to the preview origin, and uses a document sandbox. R2 serves the built asset bytes through a separate code path.

## Five PRs selected while open

The first workflow dispatch selected five open PRs at 19:29 UTC. PR #3342 closed at 19:33 UTC while its job was queued. The ARM run built all five exact heads from the original selection. Each ARM job took 33–47 seconds after getting a runner, and the run finished 118 seconds after creation. Each R2 packet was 4.85–4.86 MB before transfer compression and contained 149–151 site assets. The publisher transferred three objects per SHA and wrote the bundle last. [First dispatch](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47408743568) · [ARM build jobs](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47410843978)

| PR | Exact head | First `/about` load | Changed surface |
| --- | --- | ---: | --- |
| [#3335](https://github.com/TogetherWeOwn/two-web-next/pull/3335) | `bbcf9ab2af4befb70af0d056a82f0f56c80444e6` | 477 ms | Calendar `/events` returned 503. |
| [#3341](https://github.com/TogetherWeOwn/two-web-next/pull/3341) | `8c0fb525c7d895b60e448f83e0ec1d41cc6ce27b` | 456 ms | `/sitemap_index.xml?catalog=index` returned 500. The `/sitemap.xml` redirect retained the SHA prefix. |
| [#3342](https://github.com/TogetherWeOwn/two-web-next/pull/3342) | `b134381574f1623fa54ae57bf2ac033851e647b0` | 636 ms | `/tools/game-picker` and its stylesheet returned 200. Client interaction was disabled by the sandbox. |
| [#3343](https://github.com/TogetherWeOwn/two-web-next/pull/3343) | `0bacb350a0ba6dc443ccfdcc293d32b80b077934` | 923 ms | `/deals` returned 500 before rendering deal cards. |
| [#3347](https://github.com/TogetherWeOwn/two-web-next/pull/3347) | `fc8582732cc94e2e6f970dda863d96c23b7e65dd` | 1,077 ms | `/games/elden-ring` returned 500 before rendering review controls. |

### Request latency

All `/about` samples below returned 200. Times are end-to-end HTTP document loads, with time to first byte (TTFB) reported separately. They exclude browser painting and parallel assets. The Loader callback marks a cold bundle read via `Server-Timing`. Warm samples reuse a connection per SHA and require a cache-hit marker. Percentiles use nearest rank. The probes reached Amsterdam, London and Paris.

| Cohort | Samples | TTFB p50 / p95 | Full document p50 / p95 |
| --- | ---: | ---: | ---: |
| First request per SHA | 5 | 630 / 1,075 ms | 636 / 1,077 ms |
| Reused connections, confirmed warm | 76 | 42 / 92 ms | 43 / 94 ms |
| Fresh connections, confirmed warm repeats | 6 | 68 / 125 ms | 68 / 127 ms |
| Fresh connections, bundle reloads on repeats | 44 | 524 / 854 ms | 525 / 857 ms |

Of 50 repeat requests on fresh connections, 44 reran the loader callback. Of 80 requests in the reused-connection pass, four reran it. The p95 of five first loads is the slowest sample, so it describes this pilot cohort.

### Coverage compared with an isolated test site

| Capability | Pilot coverage | Isolated test-site coverage |
| --- | --- | --- |
| PostgreSQL and bindings | The candidate gets read-only R2 assets and preview flags. The application-specific readiness route returned 503. TWO uses PostgreSQL through Hyperdrive. A shared D1 fixture cannot supply that contract. | Test PostgreSQL and app-specific bindings support data-dependent and authenticated paths. |
| Durable Objects | The trial provisioned zero namespaces and passed zero Durable Object bindings. Dynamic Worker facets are a separate integration. | A test site can provision the app's configured classes and storage when needed. |
| Queues and schedules | The loader invokes only `fetch`. Producer bindings, consumers and cron jobs were outside the pilot. | Separate test Workers and queues support asynchronous jobs and cron probes. |
| Static assets | Namespaced public CSS returned 200 from private R2 on all five SHAs. The loader rewrites common HTML URLs. It lacks Wrangler's complete asset routing and header semantics. The sandbox disables scripts, forms and cross-origin subresources. | Native Workers Assets and normal browser execution support navigation, hydration and interaction. |
| Credentials and network | Request cookies and authorization are stripped. The child has `globalOutbound: null`. A separate synthetic probe verified Wasm, the scoped asset service and the network block. | A test site can use designated test credentials and services for qualifying integrations. |

[Cloudflare Worker Loader API](https://developers.cloudflare.com/dynamic-workers/api-reference/) · [Bindings](https://developers.cloudflare.com/dynamic-workers/usage/bindings/) · [Durable Object facets](https://developers.cloudflare.com/dynamic-workers/usage/durable-object-facets/)

## Seven-day comparison window

Cloudflare account audit, 2026-11-27 19:29 UTC through 2026-12-04 19:29 UTC. The query included successful create, update and delete activity for the `ts-two-web-*` namespace, including the `ts-two-web-next-*` convention. The audit measures API-event spans. Runner wait, builds, database setup and smoke can add time outside those spans.

| Baseline | Samples | p50 | p95 |
| --- | ---: | ---: | ---: |
| Script upload or version creation to workers.dev enable | 13 | 2.51 s (0.042 min) | 5.51 s (0.092 min) |
| Asset upload session to workers.dev enable | 2 | 8.24 s (0.137 min) | 9.47 s (0.158 min) |
| Publish prebuilt dynamic packet to R2 | 5 | 3.21 s (0.054 min) | 3.35 s (0.056 min) |

Compared with the two asset-bearing deployments, publishing the prebuilt R2 packets trimmed 5.03 s (0.084 min) at p50 and 6.12 s (0.102 min) at p95. Compared with the broader script-only span, the R2 publish median took 0.70 s longer. These spans exclude Actions wait, build time and staging smoke.

Five site Workers appeared in the audit. Five successful script deletions covered three names, with two teardowns on the single explicitly PR-keyed Worker. The successful sweep inspected zero remaining sites after the self-test teardown. Each visual-only deployment that could use the loader would trade one Worker teardown for expiry of three R2 objects. The measured cohort supports one PR-specific teardown case and zero established savings for qualifying release sites. [PR-keyed deployment case](https://github.com/TogetherWeOwn/two-web-next/pull/3334) · [Sweep and self-test](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47380638734)

## Monthly cost model

The scenarios use a 30-day month, 100 document views per active SHA-day, eight R2-served assets per document and one Loader invocation for the document. Each request uses one outer Worker invocation. The model budgets 5 ms outer CPU for each invocation, 15 ms dynamic execution per document and 250 ms startup CPU on 10% of document views. Startup is a sensitivity assumption. Cloudflare's dynamic CPU analytics aggregate at the account level, and the timing probe records client wall time. Rates apply to usage above the shared Workers Paid allowances. [Dynamic Workers pricing](https://developers.cloudflare.com/dynamic-workers/pricing/)

| Per month | 20 active SHAs per day | 50 active SHAs per day |
| --- | ---: | ---: |
| Unique Worker-days | 600 | 1,500 |
| Document views | 60,000 | 150,000 |
| Outer plus dynamic requests | 600,000 | 1,500,000 |
| Execution plus startup CPU | 5.10M ms | 12.75M ms |
| Workers increment with plan allowances available | $0.00 | $1.00 |
| Workers increment with request and CPU allowances consumed | $0.28 | $1.71 |

Workers rates are $0.002 per Worker-day after 1,000 per month, $0.30 per million requests and $0.02 per million CPU milliseconds. With all three allowances consumed by other usage, the Workers increments rise to $1.48 and $3.71 respectively. At the higher volume, the added R2 workload is roughly 2.42M reads, 4,500 writes and 0.73 GB of live packets under a 72-hour expiry. R2 adds up to about $0.90 with its included operations and storage consumed. [R2 pricing](https://developers.cloudflare.com/r2/pricing/)

At the 88% reload rate from fresh-connection repeats, the higher-volume scenario budgets 42M CPU ms, including 33M startup CPU ms. That adds $0.24 if all CPU allowance was available, or $0.59 if the allowance was already consumed, compared with the table's 10% startup scenario.

## Cleanup

On 2026-12-04 the Cloudflare API returned success for deleting the preview Worker, all 18 R2 objects (five builds and the synthetic probe), and the bucket. Post-delete listings returned zero trial matches in Workers, R2, D1, Queues, KV, Hyperdrive and custom domains. The exact Worker settings and bucket reads returned HTTP 404. The workers.dev URL also returned HTTP 404.

The x64 and ARM packaging runs now each list zero artifacts after deletion of the ten trial packets. The repository retains the archived Worker source and offline fixtures. The historical pilot commit preserves the packer, Wrangler config and one-off workflow used during the trial. [x64 run](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47408743568) · [ARM run](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47410843978) · [Pilot tool snapshot](https://github.com/TogetherWeOwn/two-web-next/tree/2a2e8e0090b26e4f1bfb2ac3327906ae1fb7844f/tools/dynamic-pr-preview) · [Pilot workflow snapshot](https://github.com/TogetherWeOwn/two-web-next/blob/2a2e8e0090b26e4f1bfb2ac3327906ae1fb7844f/.github/workflows/dynamic-pr-preview-pilot.yml)
