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
| First visit to `/`: Mona Sans bytes | The cold guest loads one 17,284-byte homepage subset. The full face can load on demand for text outside the subset. | 17,500 B | 17,500 B |

The homepage journey also compares the subset with the previous full-font stack
on the same fixture at 1280×800 and 390×844. It checks key layout measurements,
saves both renderings, and verifies that accented text requests the full face.

Results go to the job log, the step summary and
`test-results/journey-timers-<name>.json`. Field numbers live in
[rum-web-vitals.md](rum-web-vitals.md). Lower a ceiling in the PR that earns it.
