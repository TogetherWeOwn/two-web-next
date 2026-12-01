# CX journey timers

`e2e/kit-parity/journey-timers.spec.ts` runs in every `browser-smoke` job, in
the Kit journey parity step. It runs against the adapter-built Kit Worker,
which is what production serves, on the seeded disposable Postgres. It uses no
AI and makes no network calls beyond the loopback fixture. Ceilings live in
`ci/journey-budget.json`, and they only go down.

| Measure | How | Ceiling | Target |
| --- | --- | ---: | ---: |
| Shared event link → details visible | A cold guest browser (390×844, empty cache) opens `/e/<key>`. The timer stops when the event title and its time are visible. 1 warm-up and 7 timed samples, nearest-rank p75. | 1,000 ms | 1,000 ms |
| Discord sign-in → profile | A cold guest opens `/profile`, goes through `/auth/discord` and the callback, and the timer stops when the profile heading is visible. Discord's authorize page is answered in place with the redirect it sends an already-authorized user, and the fixture stubs the token and user calls. 1 warm-up and 5 timed samples, p75. Each sample signs out again. | 3,000 ms | 3,000 ms |
| First visit to `/`: all bytes | Each response a cold guest downloads from the site, weighed as brotli (quality 11) for text and raw for fonts and raster images. | see budget | 30 KB |
| First visit to `/`: critical bytes | The document plus render-blocking stylesheets, weighed the same way. | see budget | 14 KB |

Every sample uses a fresh browser context and its own TEST-NET-3 client
address, so the sign-in throttles never pool with other journeys. The results
go to the job log, the step summary and `test-results/journey-timers.json`.

The timers measure the Worker and the browser on a CI runner, not a member's
network. Field numbers come from Cloudflare Web Analytics
([rum-web-vitals.md](rum-web-vitals.md)). The weights leave out bytes the
edge adds in production: the Cloudflare Web Analytics beacon (about 10 KB,
deferred) and Cloudflare's own challenge script.

To lower a ceiling, set it to the measured CI value rounded up, in the PR that
earns it. Raising one is its own reviewed PR with the reason in its body.
