# Same-origin writes

The SvelteKit hook checks the request host with `isTrustedRequest` from
`src/http/trust-hosts.ts`. For matched writes, `src/route-ownership.ts` checks
`isSameOriginAllowed` before dispatch. For unmatched writes,
`src/kit-public-fallback.ts` calls `isSameOriginAllowed` from
`src/http/same-origin.ts`. Both use the same list of unsafe methods and
exemptions. An origin refusal precedes session lookup, body parsing,
throttling and the write handler.

The check covers **POST, PUT, PATCH and DELETE**, including admin and profile
routes, login QA, logout, JSON event writes, RSVP writes and HTML form overrides.
It does not depend on a cookie being present: unauthenticated writes must pass
it too. GET, HEAD and OPTIONS retain their existing behavior. Methods compare
case-insensitively: fetch normalizes every unsafe verb except PATCH, so a raw
lowercase `patch` spelling is guarded rather than bypassing the check.

For guarded requests:

- A supplied `Origin` must equal the serialized HTTP(S) origin of `APP_URL`.
  A configured trailing slash or path is not part of the origin. Scheme and
  port matter; sibling subdomains are not same-origin.
- Only when `Origin` is absent, `Sec-Fetch-Site: same-origin` is accepted, and
  the request URL's origin must itself equal the origin of `APP_URL`.
  `same-site`, `cross-site` and `none` are not substitutes.
- An explicit foreign, empty, malformed or `null` Origin never falls back to
  Fetch Metadata. Missing both headers and invalid `APP_URL` fail closed.
- Origin refusals return HTTP 403 with `Cache-Control: no-store, private`.
  The mounted JSON response includes `error: "cross_origin"` and a
  `request_id`. Routes that negotiate HTML can return the branded forbidden
  page and add `Accept` to `Vary` while preserving existing dimensions.
  JSON-only event writes remain JSON. Refusals retain security headers and
  set no session cookie.

## Exact exemptions

Only these **method + path** pairs bypass this guard:

| Method | Path | Why |
|---|---|---|
| POST | `/api/agent-events` | Machine ingress authenticates with its own bearer grants, budgets and replay protection, not browser cookies. The bot action boundary retains its HMAC signer. |
| POST | `/csp-reports` | Browser violation reports cannot reliably provide Origin; this bounded, sampled, non-persistent sink has no session, cookie or DB dependency and always returns 204. |
| POST | `/mcp` | Remote MCP clients can omit Origin. The hook checks the URL host and any Host header against the configured hostname. The stateless MCP handler in `src/mcp/routes.ts` validates supplied Origins and ignores cookies. |

The guard compares exact paths after `decodeRoutePath` in `src/http/path.ts`.
For example, `/%6dcp` matches the exemption. The guard preserves encoded
slashes and does not decode a second time. Other unsafe methods, trailing
slashes and child paths do not qualify. Exemption from the origin check
does not guarantee that the handler accepts the URL.
`test/same-origin-differential.test.ts` compares the hook and fallback
decisions, including encoded and malformed paths.

Do not exempt a browser route or test client just because it lacks headers.
Non-browser callers to guarded routes must send a matching Origin.
Neither Origin nor Fetch Metadata authenticates a caller.

## Regression proof

`test/same-origin.test.ts` derives unsafe method and path pairs from
`siteRouteInventory()` in `test/helpers/route-inventory.ts`. It expands
non-wildcard `ALL` entries and checks that all three exemptions are present.
For each guarded pair it sends a foreign-origin JSON request to the Kit app
with a signed moderator cookie and a filled honeypot. It expects a 403 with
`cross_origin`, a request ID, no `Set-Cookie` and no session read, creation
or revocation. `test/negotiated-guard-upload-acceptance.test.ts` checks
the refusal helper's HTML and machine responses and preservation of `Vary`.
`test/body-limit-admission.test.ts` verifies that host and origin refusals
leave the upload unread and the throttle untouched.
Unit cases cover all four methods, missing/null/malformed origins, scheme/port
mismatch, same-site Fetch Metadata, alternate request hosts, invalid config,
both admitted header forms, safe methods and exact exemption boundaries.

For a full local check, first create and migrate a fresh run-owned database
following the [README database setup](../README.md#database-and-migrations).
Never run the full suite against shared `two_web_next`.

```sh
# Replace the numeric suffix with unused digits for each run.
export TEST_DB=two_web_next_tog1234567890123456
export DATABASE_URL="postgres://agent_test@agent-testdb:5432/${TEST_DB}"
export AUDIT_IMPORT_TEST_DATABASE_URL="$DATABASE_URL"
unset LEGACY_DATABASE_URL
export PGPASSWORD=
export W1_AGENT_TESTDB=0
npm run db:migrate
npm run db:check
env -u BOT_DATABASE_URL make check
```

Never use a production or staging database for these tests.
