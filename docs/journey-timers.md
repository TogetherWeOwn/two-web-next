# CX journey timers

`e2e/kit-parity/journey-timers.spec.ts` runs in every `browser-smoke` job, in
the Kit journey parity step, against the adapter-built Kit Worker on the seeded
disposable Postgres. The fixture renders `/e/:key` with Kit; production still
renders it with Hono until that route moves to Kit. It uses no
AI and makes no network calls beyond the loopback fixture. Ceilings live in
`ci/journey-budget.json`, and they only go down.

| Measure | How | Ceiling | Target |
| --- | --- | ---: | ---: |
| Shared event link → details visible | A cold guest browser (390×844, empty cache) opens `/e/<key>`. The timer stops when the event title and its time are visible. 1 warm-up and 7 timed samples, nearest-rank p75. | 1,000 ms | 1,000 ms |
| Discord sign-in → profile | A cold guest follows the Sign in link (`/auth/discord?next=/profile`) through the callback until the profile heading is visible. Discord's authorize step is answered in place with the redirect it sends an already-authorized user; the fixture stubs the token and user calls. 1 warm-up and 5 timed samples, p75. Each sample signs out again. | 3,000 ms | 3,000 ms |
| First visit to `/`: all bytes | Each response a cold guest downloads from the site, as an estimate: decoded text recompressed with brotli quality 11, fonts and raster images raw. Edge compression is not measured. | see budget | 30 KB |
| First visit to `/`: critical bytes | The document plus render-blocking stylesheets, weighed the same way. | see budget | 14 KB |

Results go to the job log, the step summary and
`test-results/journey-timers-<name>.json`. Field numbers live in
[rum-web-vitals.md](rum-web-vitals.md). Lower a ceiling in the PR that earns it.

## Native event read database baseline

The Actions step **Kit Worker runtime fixture (disposable Postgres, fake
Discord)** emits `KIT_EVENT_READ_BASELINE` in the job log and JSON in the job
summary. It uses the adapter-built Kit Worker and a synthetic published event
in disposable Postgres. Each of three pairs uses the same checkout and event.
In each pair, the fixture starts a fresh Worker at each DB delay, then requests
the event twice. `cold` is the first event read after Worker readiness and
`warm` is the immediate repeat on that Worker. Both fetch the document.
Every sample verifies the native Kit renderer and the seeded title.

- `sqlStatements` counts PostgreSQL command completions for that request,
  including transaction control statements.
- `responseHeadersMs` measures the time from the loopback GET to receipt of
  the response headers. The proxy adds either 0 or 16 ms to database responses
  per exchange (`injectedRttMs`).
- `estimatedDbRtts` divides the difference between the minimum header times
  at the two delays by 16 ms, for cold and warm reads separately. This
  estimates DB exchanges on the response's critical path, including any
  connection setup. Pipelined statements can share an exchange.

Use the checked-out revision and raw samples in the receipt when comparing
candidates. These are fixture measurements. Production renderer ownership and
timings are read back separately through the release gate.
