# Request body budgets

Kit checks the trusted host and the request origin before it reads an upload.
Machine ingress, CSP reports and MCP have explicit origin exemptions.
The [bounded reader](../src/http/body-limit.ts) counts stream bytes even with
an understated or invalid `Content-Length`. It cancels the source on overflow.
An advertised over-budget length causes a refusal without a body read.

Routes with a shared write throttle check their upload limit before they charge
a hit. Some routes check credentials first. Profile writes check the form cap
before the session, throttle and owner checks. An oversized upload returns 413
without a session or throttle read, even when the bucket is exhausted.

`POST /events`, `PATCH /events/:key` and the five `POST /events/:key/` actions
(`publish`, `cancel`, `duplicate`, `rsvp-pause`, `rsvp-reopen`) likewise apply the existing body
cap before the shared throttle and moderator authentication. Oversized advertised
or streamed bodies return 413 without throttle rows or session reads, even when
the throttle budget is exhausted. At or under the cap, requests still run the
throttle then moderator authentication, retaining the existing 429, 401 and 403
refusals.

`POST /admin/events` and `POST /admin/events/:key` apply the `form` cap before
the `admin-write` throttle, after the admin guard. An oversized body from a
signed-in moderator returns 413 with zero throttle spend and no store read, even
when the budget is exhausted. The admin guard handles guests and non-moderators first. Moderator posts at
or under the cap spend one hit before form validation and storage.

Admin lifecycle actions (`POST /admin/events/:key/publish`, `/cancel`,
`/duplicate`, `/rsvp-pause`, `/rsvp-reopen`) and queue redispatch
(`POST /admin/queue/failed/:id/redispatch`) check the wire cap before the throttle. An
oversized moderator body returns 413 with zero admin-write throttle spend and no
store work, and stays 413 when the budget is already spent.

`POST /admin/featured` (featured cap), `POST /admin/featured/:id`
(featured cap), `POST /admin/featured/:id/unpublish` and
`POST /admin/featured/:id/delete` (action caps) likewise
decide the cap before the admin-write throttle: an oversized body is 413
with zero throttle spend even when the budget is already spent. The
moderator guard still runs first on those routes.

The staging alert probe and voice move check their action cap after
their staging checks and before the throttle. An over-cap request spends no hit.
Agent ingress runs its byte cap first: an over-cap body returns 413 with no
SQL, shield charge or client. Under-cap bodies are buffered, then the
enabled/store configuration gate runs (404/503 without SQL), then the
credential/IP shield admits once, and the SQL client opens only after the
buffered body reaches EOF. Its bound service handler does not charge a second
shield hit; the SQL client is closed on shield refusals and normal replies
(413 and source-read failures never reach admission, so no client opens for
them).
The QA environment gate runs first, so a disabled seam always returns 404 without
reads or throttle queries. `POST /logout`, `POST /logout/everywhere` and
`POST /auth/qa/:identity` (after its QA identity/token gate) apply the `action`
cap before the throttle: an oversized body returns 413 with zero
throttle-budget spend even when the bucket is exhausted, while bodies at or
under the cap keep the existing throttle-then-work order. Unauthenticated QA
probes still 404 at the gate before either. Source-read failures return a static
400; downstream route and store exceptions still reach their existing handlers.

On `POST /mcp`, [Kit's limiter](../web/src/lib/server/mcp.ts) checks the body
before the [MCP handler](../src/mcp/routes.ts) checks the shared `events-read`
budget. An oversized request returns 413 and spends no hit. A request at or
under the cap with an exhausted budget returns 429 before parsing or database reads.

## Classes and derivation

The legacy revision behind the parity port is `e1e939a` (`docs/parity.md`). These
budgets derive from its field rules as ported into the current validators, not
from a newly verified nginx/PHP configuration. They are **wire-byte budgets**,
including field names, escaping, multipart boundaries and metadata:

| Class | Bytes | Routes | Basis |
| --- | ---: | --- | --- |
| `json` | 32,768 | Event create/PATCH (also accept forms) | Event title/game 100 each, description 1,000, accessibility notes 1,000, location 255, organizer name 500, public joining link 2,048, joining instructions 5,000 (`src/admin/validation.ts`, `parseEventForm`). The 10,003 bounded UTF-16 code units need about 10 KiB single-byte encoded and at most 90,027 bytes fully percent-encoded (nine bytes per code unit); 32 KiB leaves room for realistic submissions plus dates, timezone, capacity and form/JSON framing, while all-maximum multibyte payloads are refused 413 at the wire cap before validation. |
| `form` | 65,536 | Profile PATCH/form POST; admin event create/update | Profile bio 1,000 code points, games_text 1,700 (20 games × 80 plus separators), per legacy UpdateProfileRequest (`src/profiles/validation.ts`, `docs/w10-islands-respec.md`). 2,700 four-byte Unicode code points need at most 32,400 bytes when percent-encoded; 64 KiB accommodates form keys, `_method`, trap fields and multipart framing. Also covers the smaller admin event form. |
| `agent` | 32,768 | `/api/agent-events` | StoreEventRequest maxima: title/game 100, description 1,000, location 255, timezone 64 code points (`src/agent-events/payload.ts`, `validateFields`), plus idempotency_key 255 UTF-16 units. Even JSON-escaped surrogate pairs fit well below 32 KiB with the operation/version/key envelope. |
| `mcp` | 32,768 | `POST /mcp` (cap-first) | JSON-RPC request envelope plus tool arguments (event key 26 chars, paging integers). Tool calls carry filters, never content; 32 KiB matches the `json`/`agent` tier and the public API's 32 KiB response budget. The cap runs before the shared public-read admission (zero `events-read` spend on 413). |
| `featured` | 262,144 | Admin featured create/update (cap-first) | The four bounded title/URL/image/alt strings are 255 code units each and featured `body` is 1,000 Unicode code points after trim (`src/admin/validation-featured-form.ts`, `parseFeaturedForm`); over-max bodies 422 with a field-level error. 256 KiB is the unchanged total editorial-body transport allowance, not a claim of legacy equivalence; large submissions still receive 413 before validation instead of consuming unbounded memory. The create and update posts decide the cap before the admin-write throttle (zero spend on 413). |
| `action` | 4,096 | Logout, QA login, staging alert and voice probes, event publish, cancel, duplicate, RSVP pause and reopen, queue redispatch, affiliate PATCH, featured unpublish and delete, RSVP submissions, operator and evidence method refusals | The limit covers short forms and action metadata. It also bounds uploads to endpoints that expect an empty body. |

Validation still determines which inputs are legitimate. Trimming, game
normalization, unknown fields and some unrestricted ancillary fields mean there
is no finite mathematical maximum for every input previously accepted. These
limits intentionally bound that excess; they do not change field maxima or add
support for file uploads.

## Response and exception

Every shared-limit overflow refusal is 413, `Cache-Control: no-store, private`, with no
submitted content, field names, limit internals or exception details. API routes
and callers accepting `application/json` get a refusal with a support reference.

```json
{"reason":"payload_too_large","message":"Reduce the size of your request and try again.","request_id":"0123456789abcdef-LHR"}
```

Browsers receive the corresponding branded 413 page, following the existing
shared 429 content-negotiation convention.

For `POST /mcp`, the limiter returns a JSON-RPC error regardless of `Accept`.
The JSON-RPC id is null because the request body has not been parsed. The
HTTP request ID appears in `error.data`. This example shows a 413 refusal.

```json
{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Reduce the size of your request and try again.","data":{"next":"Reduce the request size and retry.","request_id":"0123456789abcdef-LHR"}}}
```

A failed source read on `POST /mcp` returns the same shape with status 400,
the message `Check your request and try again.` and the instruction
`Fix the request and retry.` Both refusals send `Cache-Control: no-store, private`
and merge `Accept` into `Vary`.

On other routes a failed source read returns 400 through the shared `badRequest`
helper. API routes and JSON-only event writes receive a JSON refusal such as
`{"error":"bad_request","message":"Check your request and try again.","request_id":"0123456789abcdef-LHR"}`.
Other routes negotiate JSON or the branded “Check your request” page using
Accept quality and specificity. Feed paths (`.ics`, `.rss`, `.md`, `/llms.txt`)
retain the exact plaintext `Bad request`. These refusals send
`Cache-Control: no-store, private` and merge `Accept` into `Vary`. No source
exception or submitted bytes enter the response, and the route is not called.
Malformed profile and admin form bodies use this same 400 contract.

`POST /csp-reports` deliberately retains its existing 8,192-byte capped reader
and returns 204 even when it drops an oversized report. The CSP stream tests
check cancellation and the inventory test pins the byte budget.

`test/body-limit.test.ts` checks the frozen write inventory against the expected
caps. It exercises requests at and above each cap, misleading lengths, UTF-8
bytes and unbounded streams. `test/body-limit-route-admission.test.ts`
checks agent ingress separately. Admission regressions
also assert zero upload pulls and no throttle queries when trusted-host or
same-origin gates refuse advertised and chunked overflow. The separate local
`spike/hyperdrive-semantics` probe Worker is not a deployed app write route.
