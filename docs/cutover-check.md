# W16 cutover gate

> Archive note (October 2026): the W16 rehearsal and flip invocations below
> are historical. This doc remains the standing contract reference for the
> checker gates and the role-audit recipe.

This ships the checker, **not a DNS flip or permission to perform one**.
Owner slice: [TOG-10841](/TOG/issues/TOG-10841); cutover execution belongs to
[TOG-9698](/TOG/issues/TOG-9698). URL contract: [url-freeze.md](url-freeze.md).

## Manual invocations (never CI)

Node 22+ and curl 7.72+ (`--write-out %{json}`) are required. CI's selftest
also uses openssl to create a disposable local TLS certificate.

```sh
# Before: Next candidate is still separate; apex must still identify as legacy.
node ci/cutover-check.mjs --phase before --target next.togetherweown.com --json

# After: the apex itself must identify as Next and be indexable.
node ci/cutover-check.mjs --phase after --target togetherweown.com --json
```

- `--target` is a DNS host, not a URL/IP/port. In `before` it must differ from
  the apex; in `after` it must equal the apex. `--apex` defaults to
  `togetherweown.com` and is configurable for fixtures/rehearsals.
- The checker requires a published future event: it selects the first `/e/{key}`
  from the target sitemap, or uses `--event-key <published-key>`. Missing data
  is a failure, not a skipped event/ICS check. `--member-id` defaults to `0`;
  this is an anonymous access-gate check, not a member-data read.
- Optional repeated `--expect-ip <ip>` arguments make an allowlist for **every**
  returned target A/AAAA address. Without it, DNS records are reported and
  must be nonempty; routing identity, not CDN IP equality, proves which app
  answered. Cloudflare can share IPs across legacy and Next.
- Exit **0** = every check passed, **1** = one or more findings, **2** = invalid
  invocation/setup. JSON contains the phase, target, overall `ok`, and named
  checks; transport failures never count as success or UNKNOWN. Each HTTP/TLS
  check has an `address` field (null if DNS failed). Every returned address is
  probed separately, and cached only by URL + address; one healthy edge cannot
  mask a legacy, broken-TLS or wrong-status address.

## Phase contract and prerequisites

| Check | Before | After |
|---|---|---|
| Target `/up` | 200, `X-TWO-Origin: two-web-next`, `no-store` | same, on apex |
| Apex `/up` | 200, `X-TWO-Origin: two-web` | 200, `X-TWO-Origin: two-web-next` |
| Target public HTML | unscoped `X-Robots-Tag: noindex` or `none` required | no header/meta indexing prohibition, including scoped search rules |
| Target archive HTML | universal noindex | still universal noindex |
| Robots | 200, sitemap on target origin; crawlable preview can expose noindex | same; all public probes crawlable for generic, Googlebot/Googlebot-News and Bingbot |
| Sitemap/canonical | HTTPS target origin (candidate) | HTTPS target origin (apex) |
| Apex HTTPS | direct 200 | direct 200 |
| HTTP apex, HTTP/www, HTTPS/www | 301/308 directly to HTTPS apex, preserving path/query | same |
| Frozen guest URLs and retired URLs | explicit per-route statuses on Next candidate | same on apex |

The legacy `/up` identity marker is an **execution prerequisite**: the frozen
Laravel app/edge must expose a fixed `X-TWO-Origin: two-web` (or the documented
value passed as `--legacy-identity`). Its absence fails the before gate; absence
of the Next marker alone does not prove Laravel identity. This PR adds only the
Next marker; it does not alter the frozen legacy deployment or edge config.
Likewise, the www/HTTP redirects are edge configuration gates, not new app
middleware. A green local selftest does **not** prove that these are deployed.

Indexing checks parse directive names and crawler scope: `max-image-preview:
none` limits image previews and does **not** prohibit indexing. A crawler-only
`googlebot: noindex` cannot satisfy the universal preview header guard. Repeated
X-Robots-Tag fields retain separate scopes. Robots parsing strips `#` comments,
combines matching groups, falls back to `*`, handles wildcard/end-anchor paths
and percent-encoding, and applies longest-rule/Allow-tie precedence. Thus `/`,
`/*` and slash-with-comment blocks fail; a disallow for an unrelated crawler
alone does not. Canonicals on the four static leaves use configured `APP_URL`,
not the request host or query string.

All HTTPS probes require a trusted certificate and matching hostname. A/AAAA
lookups are bounded (3 seconds, one try), with ENODATA allowed for a missing
family. SERVFAIL, NXDOMAIN, refusal or timeout fail closed. Measured DNS answers
are pinned into curl without changing SNI. Each transfer is bounded to 15
seconds and 2 MiB; redirects are measured without following them, including
Discord. No secrets, OAuth codes or session cookies are supplied or persisted.
No DNS, deploy, config, database client or write HTTP method is invoked by the
checker. **GET is not side-effect-free:** OAuth start/callback routes can record
throttles/failed join attempts; `/join/discord` and `/auth/discord` also sweep
expired and issue one-use OAuth journey records. Execute live checks only in
the authorized cutover procedure; no live checks were run as part of this
card's tests.

## Frozen coverage and limits

`URL_CASES` in `ci/cutover-check.mjs` explicitly maps every code-formatted
path/pattern in the URL-freeze tables. Adding an unmapped row fails the checker
and selftest. Method-prefixed registrations in the separate mounted inventory
(e.g. `ALL /*`, `GET /admin/events/:key`, `POST /events`) belong to
~~test/route-inventory.test.ts~~, not this guest-GET gate; no write probes are added. Concrete checks include guest `/events.json` 401, guest
`/profile`, `/members/{user}` and admin 302s to `/auth/discord` (bare
`/members` and `/members/` are retired 404s), `/join/callback` 200 recovery
without a code, login callback 302 to `/?n=signin_failed`, and 404s for retired
WordPress/PHP/Livewire surfaces and removed Next diagnostics (`/health`,
`/healthz`, `/db-ping`) in both phases. `/up` is the sole health endpoint;
retired diagnostics must not return 200 or redirect to it. `/discord` must be exactly 302, no-store, to a
Discord **invite path**, not another OAuth or error URL. OAuth start Locations
must advertise the target-host callback.

Parameterized event routes use one published event; `/admin/*` uses `/admin`,
`/admin/events`, and the guest-guarded legacy bookmarks
`/admin/events/{key}/edit` and `/admin/featured-contents` (guests 302 to
`/auth/discord`; the moderator 301s stay behind the guard, alongside the
session-gated JSON 401s on `/events.json` and `/events/{key}`). This is a guest/routing/SEO gate, not an exhaustive admin,
member, OAuth, write-back, event-state, queue-health or data-parity test. `/up`
can report unknown/degraded and still prove origin identity. Sitemap checks
accept the app's nonempty `urlset` (despite the `sitemap_index.xml` name); they
do not fetch child sitemaps or arbitrary URLs supplied by a remote response.
The checker does not certify a resolver's global propagation or prove what
every CDN POP serves; preserve the JSON plus timestamp for each approved
rehearsal/flip invocation.

## Manual catalog sitemap coverage

```sh
# Routine staging check
python3 bin/catalog-sitemap-check.py --target staging
# Authorized production verification
python3 bin/catalog-sitemap-check.py --target production
```

The checker validates the complete sequence of same-origin child URLs in the index.
It fetches the first and last child sitemaps once each and checks their entries for
invalid paths, off-origin URLs, and duplicates within or across pages. It samples
the first, midpoint, and last game entries on each boundary and expects a direct
HTML 200 with one absolute self-canonical in the head.

Each run makes up to nine anonymous HTTPS GETs with no redirects or retries, up to
10 seconds per request, and byte caps of 8 MiB for the index and 2 MiB elsewhere.
Save the timestamped JSON and exit status as evidence. The report includes child
and entry counts, sample results, and the total findings with up to 20 details.
Exit 0 means pass, 1 means findings or missing evidence, and 2 means invalid usage.

## Moderator role audit (W16 pre-flip)

A read-only operator-invoked command compares the Discord-moderator set
against the app-moderator set and exits non-zero on drift with a bounded
report. Run it on the live quarterly cadence in
[the quarterly review](runbook.md#quarterly-moderator-access-review),
recording the review date, the counts, the outcome, and the follow-up actions
in the private review record. Archived schedule (pre-live, October 2026): ran
during the W16 rehearsal and again before the flip. It never
mutates roles and never prints tokens or secrets.

```sh
npm run audit:moderator-roles -- --discord-file=discord-moderators.json --app-file=app-moderators.json
npm run audit:moderator-roles -- --discord-ids=<csv> --app-ids=<csv> --json
```

- Each side needs exactly one source (`--*-file` or `--*-ids`, not both).
  Files hold a JSON array of Discord user IDs or newline/comma separated
  IDs. Exit 0 = sets match (empty-safe: no moderators on either side is a
  clean pass), 1 = drift, 2 = usage or malformed input.
- The report shows at most 20 IDs per side with exact counts; the rest is
  `…and N more`. `discord-only` IDs hold the Discord role but have no live
  app session: they gain the panel at their next login. An exit-0 result
  needs every Discord moderator signed in during the review window
  (sessions slide on a 120-minute TTL), but the live review closes on
  `app-only` = 0 with `discord-only` recorded as information.
  `app-only` IDs carry the flag
  in a live session without the Discord role: excess privilege until that
  session expires or is revoked.
- The command reads files or flags only. It opens no database, calls no
  network, and reads no `DISCORD_BOT_TOKEN`, `SESSION_SECRET` or
  `DATABASE_URL`; there is nothing credential-shaped to echo.

Build the two inputs with read-only queries. Keep variable **names** in
notes and logs, never values. Treat `app-moderators.txt`,
`discord-moderators.txt`, and `members.jsonl` as member data and
`discord-auth.conf` as a credential: run this recipe from a scratch
directory outside the checkout and keep all four files out of the repo.

```sh
# App set: live moderator sessions only (read-only SELECT). The flag lives
# on each session, is recomputed from Discord roles at login, and slides
# on a 120-minute TTL — so this list sees only currently signed-in
# moderators. Exit 0 needs every Discord moderator signed in during the
# review window; the live review still closes on `app-only` = 0.
psql "$DATABASE_URL" -tA -c \
  "select distinct user_id from web_sessions where moderator is true and revoked_at is null and expires_at > now();" \
  > app-moderators.txt

# Discord set: guild members holding a configured moderator role. Needs
# the bot's Server Members (GUILD_MEMBERS) privileged intent, curl, and
# jq. Reads are paginated (Discord caps pages at 1000; `after` resumes
# past the last-seen user ID) and roles are filtered client-side against
# DISCORD_MODERATOR_ROLE_IDS (comma-separated role IDs). The token never
# appears on a command line: curl reads the header from a config file.
# Delete that file with the ID lists after the run.
# printf, not echo: dash/sh/zsh interpret backslashes (nicknames can end in
# one), which corrupts the JSON before jq sees it.
printf 'header = "Authorization: Bot %s"\n' "$DISCORD_BOT_TOKEN" > discord-auth.conf
chmod 600 discord-auth.conf
after=0
: > members.jsonl
while :; do
  page="$(curl -sS -K discord-auth.conf \
    "https://discord.com/api/v10/guilds/$DISCORD_GUILD_ID/members?limit=1000&after=$after")"
  printf '%s' "$page" | jq -e 'type == "array"' >/dev/null \
    || { printf '%s' "$page" | jq .; exit 1; }
  printf '%s' "$page" | jq -c '.[]' >> members.jsonl
  n="$(printf '%s' "$page" | jq 'length')"
  [ "$n" -lt 1000 ] && break
  after="$(printf '%s' "$page" | jq -r '.[-1].user.id')"
done
jq -r --arg roles "$DISCORD_MODERATOR_ROLE_IDS" '
  ($roles | split(",") | map(gsub("^\\s+|\\s+$"; "")) | map(select(length > 0))) as $want
  | select((.roles // []) | map(select(IN($want[]))) | length > 0)
  | .user.id' members.jsonl | sort -u > discord-moderators.txt
# After the audit completes, delete all four working files:
# rm app-moderators.txt discord-moderators.txt members.jsonl discord-auth.conf
```

A clean audit is one live receipt, not permission to change cadence or scope.
On drift, record `discord-only` as information (those moderators gain the panel
at next login), clear any `app-only` access (revoke that session or wait out
the 120-minute TTL), then re-run until `app-only` is 0 and close per
[the quarterly review](runbook.md#quarterly-moderator-access-review). Treat
`app-moderators.txt`, `discord-moderators.txt`, and `members.jsonl` as
member data and `discord-auth.conf` as a credential: keep all four files
out of the repo and delete them after the run:
`rm app-moderators.txt discord-moderators.txt members.jsonl discord-auth.conf`.

## Local-only verification

```sh
npm run test:cutover
npm run check
```

`check` runs the selftest in the required CI job. Selftests use only loopback
HTTP/TLS servers, injected DNS stubs, disposable certificates and local files.
They do not query real domains, follow external redirects, use Discord secrets
or connect to any database. Vitest also feeds actual Hono-rendered static-leaf
HTML into the canonical/indexing gates and actual retired diagnostic and bare
member-index responses into the URL-status gates in both phases (~~test/cutover-routes.test.mjs~~).
Retired-path fixtures pin 404 independently of `URL_CASES` and reject 200s/redirects;
the actual-route tests supply no database bindings. These are in-process
requests with no database connections or live sockets. The rest of the suite uses local fixtures when
`DATABASE_URL` is unset, or approved agent-testdb/CI service containers only.

Implementation references:
- [RFC 9309 robots parsing](https://www.rfc-editor.org/rfc/rfc9309.html#section-2.2)
- [Robots meta and X-Robots-Tag directive/scope syntax](https://developers.google.com/search/docs/crawling-indexing/robots-meta-tag)
- [Hono local request testing](https://hono.dev/docs/api/hono#request) (environment binding overload verified in installed Hono types)
- [Node DNS Resolver API](https://nodejs.org/docs/latest-v24.x/api/dns.html#class-dnspromisesresolver)
- [curl --resolve](https://curl.se/docs/manpage.html#--resolve),
  [--disable](https://curl.se/docs/manpage.html#--disable) and
  [--write-out](https://curl.se/docs/manpage.html#--write-out) (verified with
  the installed curl 8.14.1 manual)
- Legacy `TogetherWeOwn/two-web/ci/cutover-check.mjs` (curl handshake rationale)
  and `ci/live-seo-probe.mjs` (retired URL set); WordPress account retirement,
  Automattic unbinding and plan/account actions are deliberately not ported.
