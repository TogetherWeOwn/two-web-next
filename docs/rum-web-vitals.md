# Real-user Web Vitals (production)

Cloudflare Web Analytics measures real visitors: the edge injects its
cookieless beacon into eligible HTML responses, and the beacon reports to
same-origin `/cdn-cgi/rum`. The `rum-web-vitals.yml` workflow ([removed with the old setup layer](https://github.com/TogetherWeOwn/two-web-next/pull/3520);
nothing runs it now) read the last 24 hours nightly (04:23 UTC) through the Cloudflare GraphQL
Analytics API and fails when a 75th percentile exceeds its budget in
`ci/rum-budget.json`:

| Metric | Budget (p75) |
| --- | --- |
| Largest Contentful Paint | 2500 ms |
| Cumulative Layout Shift | 0.1 |
| Interaction to Next Paint | 200 ms |

## Beacon boundary

Owner decision (2026-12-01): we cannot improve what we do not measure, so the
Cloudflare Web Analytics beacon runs on every page of `togetherweown.com`,
member and admin pages included, with all of its features on. Disable a
Cloudflare feature only when it has a cost that no use case justifies. The
current privacy policy covers this beacon.

- **Script and collector.** The Kit Worker allows Cloudflare's integrity-pinned
  `static.cloudflareinsights.com/beacon.min.js` and its versioned URLs in
  `script-src` for apex HTML responses. The collector uses the existing
  `connect-src 'self'` policy.
- **Zaraz stays off.** The zone Configuration Rule that disables Zaraz on the
  apex (legacy GA4, Google Ads and Meta tags) remains until an owner-approved
  ad phase. No other third-party tag runs.
- **No secrets in reported URLs.** The beacon reports the page URL, the
  referrer and the LCP element. No secret, password, token or invite key may
  appear in a URL path or query of an HTML page. One-time OAuth and OpenID
  values (`code`, `state`, `openid.*`) arrive only on the Discord and Steam
  callbacks (`/auth/discord/callback`, `/join/callback`, `/auth/steam/callback`).
  The beacon strips the query from the page URL and referrer it reports, and
  every response to those callbacks (any trailing-slash, case or encoded
  variant) or to any URL with `code`, `state`, `openid.*` or `steam_notice`
  parameters sends `Referrer-Policy: strict-origin` (`referrerPolicyFor` in
  `src/http/secure-headers.ts`), so the beacon request and onward navigation
  carry only the origin. Not `no-referrer`: that would send `Origin: null` on
  form posts, which the same-origin guards refuse. The beacon keeps the path
  and the LCP resource URL as they are, so no route may put a credential in a
  path or in an image URL; a new route that receives one in a URL redirects to
  a clean URL before rendering a page.
  One named exception: the price alert stop page (`/alerts/stop?t=`) renders
  with its sealed token in the query, because a DM link must work without
  sign-in, cookies or JavaScript. The token reveals no member ID and can only
  turn alerts off. The page is no-store and is a credential path, so it sends
  `Referrer-Policy: strict-origin`, and its form posts to the clean
  `/alerts/stop`. The beacon strips the query, and staging and production Workers
  logs redact query strings.
- **Beacon requests carry cookies.** `sendBeacon` sends credentials, so every
  `Path=/` cookie reaches Cloudflare's `/cdn-cgi/rum` endpoint: the session
  cookie and, while a Discord sign-in or join is pending, the signed OAuth
  state cookie. Cloudflare's edge already receives these cookies on every
  request it proxies. Privacy & Legal accepted the credentialed beacon
  residual (ruling 2026-12-01); no log we configure may keep it.
- **No secrets or message content in any beacon or log.** This covers
  secrets, tokens, invite keys and message content, in the beacon and in every
  log we configure.
- **Global Privacy Control is honoured.** One zone Configuration Rule disables
  RUM on the apex when the request header `Sec-GPC` equals `1`.
  The rule expression is
  `(http.host eq "togetherweown.com" and any(http.request.headers["sec-gpc"][*] eq "1"))`
  with `disable_rum` set to `true`.

**Enable** (production configuration change, release gate). First, verify
that the current policy on `/privacy` discloses Cloudflare Web Analytics on
all pages and explains the Global Privacy Control opt-out. Verify the live
apex HTML CSP allows the beacon before changing the zone. Save the
Configuration Rules entrypoint, add the GPC rule, then delete the rule
"Temporary production RUM privacy containment"
(`(http.host eq "togetherweown.com")` → `disable_rum`).
Leave the apex Zaraz rule and the staging rule (`next.togetherweown.com` →
RUM and Zaraz off) unchanged. In a real browser, verify the integrity-pinned
script loads and sends a same-origin `/cdn-cgi/rum` POST on `/`, `/join`,
an event page, a signed-in member page, an admin page, and a callback failure.
If the eligible HTML lacks the script, check the edge response for
`Cache-Control: no-transform`, which can prevent injection.
For the failure, use a synthetic query marker and check the beacon URL,
`Referer` and body for the marker before recording the result. Confirm that
a navigation with `Sec-GPC: 1` gets no beacon element or POST.

**Rollback:** recreate the containment rule with the same expression and
action, then confirm fresh HTML has no beacon. The GPC rule's rollback is to
delete it, which also needs a policy text change. Tabs opened before rollback
keep their beacon until closed.

See the [Mailflare runbook](../integrations/mailflare/README.md) for the webmail sign-in hook.

## Public network status Worker

The status Worker uses a manual Cloudflare Web Analytics installation. The
[response hook](../src/status-worker/rum.ts) is packaged separately from the
apex Worker. It is off unless `STATUS_RUM_ENABLED` is exactly `true`,
`STATUS_RUM_HOSTNAME` matches the request's hostname, and
`STATUS_RUM_SITE_TOKEN` is the public site token from the dashboard snippet
for that hostname. Configure the hostname as a lowercase DNS name without a
scheme, port or path, and use runtime bindings for the hostname and token.
Leave the flag unset or set it to `false` in the default deployment configuration.

In the status Worker's source, import `withStatusRum` and apply it once to the
final result of the existing status handler. Keep all renderer cache reads,
writes and revalidation inside that handler. For a JavaScript-only checkout,
export the module from this repository before bundling that Worker:

```sh
npm exec --no -- esbuild src/status-worker/rum.ts --format=esm --target=es2019 \
  --outfile="$status_checkout/src/status-rum.js"
```

The ES2019 target lowers optional chaining for Flareact's webpack 4 parser.

For a service-worker entry point such as Flareact, use the original request
and response at `respondWith`:

```js
import { withStatusRum } from './src/status-rum.js';

event.respondWith(
  handleEvent(event, pages, DEBUG).then((response) =>
    withStatusRum(event.request, response, {
      STATUS_RUM_ENABLED: globalThis.STATUS_RUM_ENABLED,
      STATUS_RUM_HOSTNAME: globalThis.STATUS_RUM_HOSTNAME,
      STATUS_RUM_SITE_TOKEN: globalThis.STATUS_RUM_SITE_TOKEN,
    }),
  ),
);
```

For a module Worker, pass the `env` argument to `withStatusRum`. Bundle the
hook with the existing Worker and preserve its bindings, triggers and routes.
Start with beacon-free renderer HTML and keep automatic injection and Zaraz
off. The hook instruments successful HTML GETs to the public homepage (`/`)
without a query string and sets `spa: false` to disable measurement of
client-side navigations. Both the instrumented and GPC responses send
`no-store`. Renderer cache hits still pass through the hook. A downstream
cache hit can bypass the Worker entirely. Before enabling the flag, remove
cache overrides for status HTML, configure any downstream shared cache to
bypass status HTML, and purge existing HTML entries for the status hostname.
Browsers can retain their previously cached beacon-free page until they receive
a fresh 200 response.

The script loads from `https://static.cloudflareinsights.com/beacon.min.js`
and the manual collector is `https://cloudflareinsights.com/cdn-cgi/rum`.
If the Worker serves a CSP, permit the exact script URL in `script-src` (or
`script-src-elem` when present) and `https://cloudflareinsights.com` in
`connect-src`, keeping the existing directives. The mutable manual snippet
has no supported integrity pin. The hook sends `Referrer-Policy: no-referrer`
on the instrumented page and sets the same policy on the script itself.
GPC and flag-off responses keep the renderer's referrer policy.
[Cloudflare manual snippet and CSP](https://developers.cloudflare.com/web-analytics/faq/)
[Cloudflare SPA measurement](https://developers.cloudflare.com/web-analytics/get-started/web-analytics-spa/)

**Protected activation.** Use the serving status Worker's source and release
path. Verify that the live privacy policy names the network status page and
discloses its Web Analytics and GPC opt-out. Qualify the exact candidate on an
isolated Worker using its hostname and a matching status test site token.
Use GET for browser smoke. Verify one script and a successful POST to the manual
collector on a normal visit. Verify zero scripts and collector POSTs with
`Sec-GPC: 1`, including both visit orders at the same URL. Also check the
flag-off, alternate hostname and non-HTML responses. On the instrumented
homepage, navigate to a synthetic marker path without reloading. Confirm the
navigation produces no additional report and no collector payload contains
the marker. If the homepage has forms, verify that submissions still work
under `Referrer-Policy: no-referrer`. Verify the served homepage and its LCP
resource URLs are credential-free, including images and CSS URLs. Inspect the
collector request and configured logs with synthetic URL and referrer markers.
Confirm no request cookies, credentials, secrets or message content are
collected. Capture the previous Worker version before enabling the flag
through the protected release. Repeat the smoke on the live hostname and
watch status health and errors for 30 minutes.

**Rollback.** Redeploy with `STATUS_RUM_ENABLED=false` or restore the captured
Worker deployment version through the protected status release path. Verify
ordinary and GPC GETs at the same URL return beacon-free HTML. Check the
status and health endpoints. If a downstream rule cached a response against
its directives, remove the override and purge the affected HTML URLs. Reload
tabs opened before rollback to discard the script already loaded in them.

## Two independent verdicts

The production workflow runs
`node ci/rum-check.mjs --require-collection --report-host-collection`.
Apex collection health is required: missing configuration or fewer than `minSamples`
(50) samples in the captured 24-hour window exits **2**, not green performance.
This does not claim a p75 breach or diagnose why collection is insufficient.
Do not lower `minSamples` or generate traffic to make the check green.

Every result includes `collectionHealth` and `metricVerdict` in addition to the
existing `kind`, `code` and bounded summary:

| Evidence | Collection health | Metric verdict | Required exit |
| --- | --- | --- | --- |
| Any required setting absent | `not-configured` | `not-evaluated` | 2 |
| Valid empty group list or 0–49 samples | `insufficient` | `not-evaluated` | 2 |
| At least 50, all metrics observed and within budget | `healthy` | `pass` | 0 |
| At least 50, one or more observed p75 values over budget | `healthy` | `over-budget` / `over-budget (partial)` | 1 |
| At least 50, no breach, some/all metrics explicitly unavailable | `healthy` | `partial` / `unavailable` | 0 |
| Invalid JSON, malformed GraphQL data or missing/non-finite required quantiles | `invalid-response` | `not-evaluated` | 1 |
| HTTP/GraphQL/network failure, deadline or body ceiling | `unavailable` | `not-evaluated` | 1 |

A negative API quantile means **n/a**, never zero or an observed pass. With
sufficient samples the other observed metrics remain enforced; an all-n/a day
has no metric pass. For compatibility `kind: "pass"` means no observed breach,
so consumers must inspect `metricVerdict` to distinguish partial/unavailable
metrics. The table labels unavailable rows `unavailable` and low-sample observed
rows `not evaluated`, not `ok`. Collection health `healthy` establishes query
admission and sample sufficiency, not complete metric availability or coverage
of all visitors. Summaries go to stdout and the GitHub step summary.

Without `--require-collection`, the CLI is diagnostic: `skipped` and
`insufficient` keep exit 0 but still show their explicit missing-evidence
verdicts. This mode is not production monitoring evidence. The retry wrapper
preserves the requirement on both attempts. Malformed data and transport errors
fail in either mode. Only a structurally valid empty/low-sample result is
`insufficient`; numeric p75 quantiles are mandatory once the sample floor is met.
Budgets only go down; raising one is its own reviewed PR.

## Status and webmail collection

The nightly job summary also includes one count-only row each for the network
status and webmail sign-in sites. All sites use the same captured 24-hour window.

| Host | Optional repository variable |
| --- | --- |
| `status.togetherweown.com` | `CF_RUM_STATUS_SITE_TAG` |
| `webmail.two.gg` (sign-in only) | `CF_RUM_WEBMAIL_SITE_TAG` |

Use the distinct Cloudflare Web Analytics site tag for each approved site in
the production account. Each row gives the collection verdict and the aggregate
sample count when available. A missing tag is `not-configured`, a valid count
below 50 is `insufficient` (including zero), and at least 50 is `healthy`.
Missing shared account configuration, reused tags, query failures and invalid
responses are `unavailable`. Low counts alone cannot distinguish low traffic
from collection loss. The two optional queries run independently after the
apex check finishes. Each uses the existing response bounds and gets one
attempt. The required apex check determines the workflow conclusion.

## Transport bounds

`ci/rum-check.mjs` uses one **10,000 ms total deadline**
(`RUM_TRANSPORT_TIMEOUT_MS`) from fetch start through response-body completion.
Headers and each body chunk share the same deadline; a dripping body cannot
extend it. The deadline settles independently even if fetch or a body read
ignores abort. It is separate from the workflow's whole-job timeout.

The response is read as bytes with a **65,536-byte (64 KiB) ceiling**
(`RUM_MAX_RESPONSE_BYTES`) before JSON parsing. These are the bytes exposed by
fetch after HTTP content decoding, not JavaScript string lengths or compressed
wire bytes. Exactly the ceiling is allowed; the first chunk exceeding it is
refused without waiting for EOF. UTF-8 characters split across chunks are decoded
only after the complete bounded body arrives.

A timeout or oversized response exits nonzero as `timeout` or
`response-too-large`, with a fixed summary stating **Budgets not evaluated.**
Neither outcome means insufficient samples or a metric-budget pass. Both abort
the request and attempt response-body cancellation without awaiting disposal;
throwing, rejecting or stalled cleanup and late transport completion cannot
replace the result or emit another summary. Provider payloads and credentials
are omitted. Synthetic tests may override `timeoutMs` and `maxResponseBytes`
through `runRumCheck`; the CLI uses the constants above. No Analytics query,
credentials, schedule or metric thresholds change with these bounds.

## Bounded rate-limit recovery

`runRumCheck` remains a single attempt. The CLI uses
`runRumCheckWithRateLimitRetry`: at most two requests, retrying only after a
completed HTTP 429 response (JSON or non-JSON). Stalled requests, failed body
reads and oversized responses never qualify. Neither do network errors,
401/403, 5xx, HTTP 200 GraphQL errors, malformed data or metric-budget failures.

A valid `Retry-After` integer-seconds value or future HTTP-date (IMF-fixdate,
RFC850 or asctime) sets the cooldown, with a one-second minimum. A wait above **300 seconds** returns the original
failure without retrying; it is never clamped downward. Absent, malformed,
negative, current or past values use the default **300,000 ms** cooldown
(`RUM_RATE_LIMIT_COOLDOWN_MS`); `RUM_MAX_RATE_LIMIT_WAIT_MS` caps the allowed wait.
Cloudflare documents a [five-minute GraphQL rate window](https://developers.cloudflare.com/analytics/graphql-api/limits/).

Both attempts use the same captured 24-hour query window and credentials. Each
keeps its own 10-second total deadline and 64 KiB response ceiling. The second
result is evaluated normally: repeated 429s and genuine budget breaches still
exit nonzero. Summaries report the safe numeric cooldown, never provider payloads,
header text or identity. The workflow's **eight-minute** whole-job timeout fits
300 seconds of cooldown, two 10-second apex attempts, up to 10 seconds for the
parallel supplemental queries and setup allowance.

**Loop:** a failed run on `main` is re-run once by the host flake ledger. If it
fails again, a private main-red card goes to the Web Engineer, whose fix goes
through the normal PR gates (Lighthouse, visual regression, journeys).

## Setup (one-time, account owner)

1. In Cloudflare, create an API token with only **Account → Account Analytics →
   Read** for the production account. No other permission.
2. Add it as the secret `CF_ANALYTICS_READ_TOKEN` in the `main-ci` and `production`
   Environments (both limited to `main`). Never as a repository secret: merge-queue
   runs can read repository secrets. When rotating, update both Environment copies.
3. Add the repository variables `CF_RUM_ACCOUNT_ID` (the production account id)
   and `CF_RUM_SITE_TAG` (Web Analytics → the production site → site tag).

Until all three exist, required production monitoring reports `not-configured`
and fails collection health. Creating a token or changing production collection
is a separately authorized setup action; a monitoring failure is not permission
to deploy, broaden token scope or alter CSP. A credential failure stops attempts;
never try another key.

## Observed collection evidence (2026-11-04)

Read the completed scheduled runs, not their green conclusion alone. These are
rolling 24-hour windows ending at each actual query, not calendar-day totals or
unique visitor counts; delayed schedules can leave gaps or overlap.

| Run created (UTC) | Samples | LCP p75 (ms) | CLS p75 | INP p75 |
| --- | ---: | ---: | ---: | --- |
| [2026-10-28 10:40](https://github.com/TogetherWeOwn/two-web-next/actions/runs/40674027313) | 21 | 1457 | 0 | n/a |
| [2026-10-29 10:58](https://github.com/TogetherWeOwn/two-web-next/actions/runs/40861681379) | 20 | 1380 | 0 | n/a |
| [2026-10-30 10:55](https://github.com/TogetherWeOwn/two-web-next/actions/runs/41044307982) | 21 | 1217 | 0 | n/a |
| [2026-10-31 10:27](https://github.com/TogetherWeOwn/two-web-next/actions/runs/41192851234) | 19 | 1319 | 0 | n/a |
| [2026-11-01 11:22](https://github.com/TogetherWeOwn/two-web-next/actions/runs/41301633539) | 23 | 1417 | 0 | n/a |
| [2026-11-02 12:39](https://github.com/TogetherWeOwn/two-web-next/actions/runs/41446440456) | 22 | 1490 | 0 | n/a |
| [2026-11-03 12:04](https://github.com/TogetherWeOwn/two-web-next/actions/runs/41632688788) | 19 | 1288 | 0 | n/a |

All seven runs explicitly said `budgets not enforced`; none proves 50 real
samples/day. The latest ran at head `61cb82e136bd6f2bb3fe8e86c599bf467234f969`.
The same 19-sample fixture now produces required exit 2, collection health
`insufficient`, metric verdict `not-evaluated`, rather than a performance pass.

Bounded public reads on 2026-11-04 used two homepage GETs (default curl and a
browser-like User-Agent plus `Accept: text/html`) and one static beacon-script
GET. Default curl HTML omitted the beacon; browser-like HTML included the
Cloudflare Insights beacon, integrity attribute and a nonce matching the
response CSP. Its script contains a same-origin `/cdn-cgi/rum` transport path,
which the page's `connect-src 'self'` admits. No JavaScript was executed, no
beacon submitted, no authenticated collection setting written, and no database
queried. No tokens, nonce values or account/site identifiers are recorded here.

The successful queries and nonzero counts rule out wholly absent configuration
or a total collection outage in those windows. The public setup check found no
obvious beacon/CSP admission defect. The shortfall is **low observed RUM volume**;
low real visitor volume versus partial collection loss remains **unknown**:
there is no independent page-view denominator, cross-route/browser delivery
proof or observed beacon receipt in this evidence. Do not label collection
complete from a single HTML response. The remaining prerequisite is authorized,
read-only comparison of real daily page views with received Web Vitals and
route/browser collection coverage, followed by a real 24-hour window reaching
50 samples. If real volume is lower, the monitoring evidence remains
insufficient until the product requirement is explicitly revised; neither
synthetic traffic nor a lower sample floor satisfies it.
