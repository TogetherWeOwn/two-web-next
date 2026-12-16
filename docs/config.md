# Configuration reference

Use the [Worker environment types](../src/env.ts) and
the [Wrangler configurations checked in CI](../ci/check-config-docs.mjs) as the source of truth.
See the [operations runbook](runbook.md) for deployment and recovery.
Document only secret **names**. Never copy secret values into this file,
PRs, logs or command arguments.

## Environment model

- **dev:** local Wrangler plus untracked `.dev.vars`; SQL tests use the central
  `testDatabaseUrl` guard: `agent-testdb:5432` with user `agent_test`, an empty
  password, and database `postgres`, `two_web_next`, `w15_tests`, or numeric
  `two_web_next_tog<digits>`. Arbitrary database names are refused. The disposable
  CI Postgres service is accepted only with both CI flags set to `true` and its
  `localhost:5432/postgres` coordinates plus `postgres:ci` credentials. Full
  local checks use a fresh run-owned database, not shared `two_web_next`. Never
  test/probe/verify production or staging databases. On a credential failure, stop
  without substitution.
- **staging:** the reviewed Kit Worker configuration is
  [`web/wrangler.staging.jsonc`](../web/wrangler.staging.jsonc); it points at
  `next.togetherweown.com` and defaults all Kit route families to Hono.
  Automatic `workflow_run` deploys use `KIT_STAGING_ROUTE_FAMILY` from the
  GitHub `staging` Environment and select Hono if the value is unset or
  unrecognized. Manual `workflow_dispatch` on `main` uses only
  `kit_route_family`, defaults to `hono`, and does not save its selection for
  automatic deploys. The `events-join` family enables Kit for `/events` and
  `/join` only. For the full list, see the
  [runbook's route family options](./runbook.md#deploy-and-record-the-rollback-pointer).
  The `staging` Environment supplies deployment-scoped values; it is not a
  human approval gate or Wrangler named environment. Worker
  name is `two-web-next`; Hyperdrive's resource name is not a Worker selector
  or isolation guarantee. `wrangler.jsonc` remains the Hono config and the
  production config (never the staging target).
- **prod (live):** [`wrangler.jsonc`](../wrangler.jsonc)
  declares a named **`env.production`** block (isolated Worker name, apex
  route, producer-only queues, Hyperdrive binding and explicit vars; bindings
  and vars are not inherited), and [`wrangler.jobs.jsonc`](../wrangler.jobs.jsonc)
  declares the jobs **`env.production`** block (both production consumers and
  both production crons; see
  [production-jobs-handoff.md](./production-jobs-handoff.md)).
  Every merge to `main` deploys it: [`deploy-production.yml`](../.github/workflows/deploy-production.yml)
  runs `scripts/deploy.sh` on the `production` Environment, which admits only
  `main` and has no reviewers. The script applies this commit's migrations,
  uploads a Version and promotes it 5/50/100% with smoke checks, rolling back on
  failure. The old `deploy-production.yml`
  ([removed with the old setup layer](https://github.com/TogetherWeOwn/two-web-next/pull/3520))
  also enforced `PRODUCTION_DEPLOY_ENABLED`, a staging soak, `PRODUCTION_HOLD_UNTIL`
  and forward-ancestry admission; the deploy no longer runs any of those checks.
  The optional [privacy attach operation](runbook.md#privacy-document-edge-route)
  reads `PRODUCTION_DEPLOY_ENABLED`, `PRODUCTION_HOLD_UNTIL` and
  `PRODUCTION_AUTO_APPROVE` only for its own admission checks. Detach remains
  available during a hold. Neither operation changes these variables.
  Production DNS and database/queue provisioning stay separately gated. There is no
  `env.staging` block. Do not infer isolation from a var's name or these labels.

`dev/staging/prod` in the table means the setting is applicable in each, with
production still planned. Optional settings are not supplied by Wrangler unless
stated. Required TypeScript fields do **not** imply runtime startup validation;
there is no central startup validator; `/up` readiness is the gate (absent
secrets fail `config: "missing"`, a weak `SESSION_SECRET` fails
`config: "weak"`). Absence and connection/API failure
are separate cases, and there is no credential failover after an error.

## Checked Worker inventory

The marked table is machine-checked. Keep exactly one row for each distinct
`Env`/`JobsEnv` key, including inherited `AgentEventsEnv` fields. Default means
an actual code fallback or a checked-in Wrangler value, not a recommended value.

<!-- config-docs:start -->
| Name | Kind | Environments | Default | Failure behaviour |
| --- | --- | --- | --- | --- |
| `APP_URL` | Public var, required | dev/staging/prod | Main and Kit staging Wrangler: `https://next.togetherweown.com`; local config: `http://localhost:8787`; no code fallback | Used for callback/canonical URLs, exact Origin checks, and the TrustHosts request-host allowlist: only this hostname is admitted, others get the branded DB-free 404. Bad configuration can break those paths; invalid/nonproduction origins are noindexed. |
| `ASSETS` | Optional Fetcher binding | dev/staging/prod | Hono main/local Wrangler: `ASSETS` bound to `./public`; Kit staging/production configs: `.svelte-kit/cloudflare` | Hono: static requests pass the Worker host guard before any asset lookup (`run_worker_first: true`), and its guarded 404 fallback serves admitted GET/HEAD misses from `ASSETS`. Kit (`run_worker_first: false`): existing `/_app` and `public/` files are served from the edge with `web/_headers`; every other path, including a missing file, runs the Worker ([`ci/kit-asset-routing.mjs`](../ci/kit-asset-routing.mjs)). Refused hosts get the branded DB-free 404 with no asset read. Where unbound, Hono skips the lookup and keeps the branded 404. |
| `CF_VERSION_METADATA` | Optional Worker Version Metadata binding | staging + production | Kit staging config: `version_metadata` binding `CF_VERSION_METADATA`; root Wrangler also declares it at top level and in `env.production` (bindings are not inherited); jobs Wrangler declares it at top level; never in local config | Absent binding, or one without a string `id`, leaves `/up` unchanged (no `revision` key) and structured log lines carry `build_sha`/`release: null`. When present, `/up` adds `revision: { version_id, commit }`: the Worker Version ID that `wrangler rollback` takes, and the deploy commit parsed from the version tag (a full lowercase 40-hex SHA, or the first component of production's `<sha>-<run-id>-<attempt>` tag), else `null`; the same parsed commit tags every structured log line. Informational: it never changes the HTTP status. |
| `DISCORD_CLIENT_ID` | Public var, required | dev/staging/prod | Main and Kit staging Wrangler: configured Owen application ID; local config: blank; no code fallback | Missing/wrong ID breaks OAuth exchange: ordinary login redirects with `signin_failed`; join shows recovery (503). |
| `DISCORD_GUILD_ID` | Public var, required | dev/staging/prod | Main, Kit staging and jobs (`wrangler.jobs.jsonc`) Wrangler top level (staging guild `1545644954272137297`): staging guild; env.production in `wrangler.jsonc` and `wrangler.jobs.jsonc` (guild `326474832151838730`): production guild; jobs preview: unset; local config: blank | Invalid snowflake hides the join widget; auto-join/lookup failures deny member/moderator status without blocking ordinary sign-in. Scheduled-event reads degrade. |
| `DISCORD_INVITE_URL` | Public var, required | dev/staging/prod | Main and Kit staging Wrangler and invite helper: configured WEB-HOMEPAGE campaign invite; local config: blank (helper uses fallback) | `/discord`, join recovery, both join pages (Hono and Kit) and the `/join.md` alternate reject non-HTTPS/non-Discord URLs, warn and use the built-in invite. Every rendered invite link uses the floor. |
| `RULES_LAST_UPDATED` | Optional public var (`YYYY-MM-DD`) | dev/staging/prod | Unset; no stamp | Empty hides the stamp; invalid syntax or impossible month/day combinations warn and hide it. Checks month lengths and Gregorian leap years while preserving four-digit year strings. |
| `FAQ_LAST_REVIEWED` | Optional public var (`YYYY-MM-DD`) | dev/staging/prod | Unset; no stamp | Empty hides the stamp; invalid syntax or impossible month/day combinations warn and hide it. Checks month lengths and Gregorian leap years while preserving four-digit year strings, mirroring `RULES_LAST_UPDATED`. |
| `DB` | Optional Hyperdrive binding | dev: omitted in local config; staging/prod: provisioned database binding | Main and Kit staging Wrangler: configured `DB` Hyperdrive binding; local config: unbound | Web falls back to this when the explicit URL is empty/absent. Missing both sources yields guest-only nonpersistent sessions and unavailable DB features. Connection failures do not retry another source. |
| `DISCORD_CLIENT_SECRET` | Secret, required | dev/staging/prod | None | Missing/invalid OAuth credentials fail exchange; ordinary login redirects with `signin_failed`, join shows recovery (503). Absent or empty fails `/up` readiness (503, `config: "missing"`). |
| `DISCORD_BOT_TOKEN` | Secret, required on web Workers | dev/staging/prod; optional on the jobs Worker, where it is used only for price alerts and its absence only keeps them off ([jobs-handoff.md](jobs-handoff.md#the-shared-bot-token)) | None | On web Workers: must belong to the client application; the bot must be in the target guild with Create Instant Invite permission for auto-join. On staging jobs: only a staging-only alert bot's token, never the web token ([jobs-handoff.md](jobs-handoff.md#the-shared-bot-token)); jobs never checks `/up` readiness. Failed auto-join/role lookup denies member/moderator status but ordinary login continues; join offers invite recovery, calendar reads return an error/empty state. Absent or empty fails `/up` readiness (503, `config: "missing"`). |
| `SESSION_SECRET` | Secret, required | dev/staging/prod | None; local example recommends 32+ random bytes | Invalid signatures become guest/failed OAuth state. Absent or empty (including whitespace-only) fails `/up` readiness (503, `config: "missing"`). A configured value under 32 characters or with leading/trailing whitespace fails readiness too (503, `config: "weak"`); the body names neither the secret nor its value, and the server log names the secret and the requirement, never the value. There is no graceful configuration fallback, and a missing value can break signing. See [strength and rotation](#session_secret-strength-and-rotation). |
| `DATABASE_URL` | Optional connection string; treat credential-bearing URLs as secrets | dev: test database; staging/prod: optional explicit override, normally use `DB` | None in runtime; local example uses the test container | Normal web selection is explicit URL then `DB`. No source means guest-only sessions, no-op roster persistence and unavailable DB-backed features. Generic human throttles use the same selection (nonempty explicit URL, then `DB`); with neither source configured they allow the request, and a selected store that fails to connect or errors also allows it — the other source is never retried after that failure. Web producers, jobs and `/up` share explicit URL then `DB` selection, with jobs accepting the legacy alias last (below). |
| `BOT_DB` | Optional Hyperdrive binding | dev: unset (use `BOT_DATABASE_URL`); staging/prod: bot-reader Hyperdrive binding | Unbound locally; staging and production bind the bot-reader Hyperdrive | Homepage counts and profile stats read the bot-owned `web_v1` views through this binding (read-only `two_web_reader` grant). Missing both bot sources hides the counts and the stats block; the web `DB` is never read for them. Connection failures do not retry another source. |
| `BOT_DATABASE_URL` | Optional connection string; treat credential-bearing URLs as secrets | dev: test database carrying `web_v1`; staging/prod: optional explicit override, normally use `BOT_DB` | None in runtime | Counts and profile-stats selection is explicit URL then `BOT_DB`. No bot source means hidden counts and hidden stats block. Never point tests or local runs at a production or staging bot database. |
| `DISCORD_MODERATOR_ROLE_IDS` | Optional public var (comma-separated snowflakes) | dev/staging/prod | Main and Kit staging Wrangler top level (staging guild `1545644954272137297`): staging Owner+Moderator pair `1546211363578191873,1545648550329851946`; env.production (guild `326474832151838730`): production pair `1546777855801954408,1546777856984481792`; local/unset: blank, no moderators | Only trimmed 10–25 digit role IDs survive parsing. Blank/invalid allowlist or lookup failure gives `moderator=false`; sign-in continues. Deployment preflight requires exactly the guild-bound Owner+Moderator pair from the same source config published by Wrangler: each environment's pair must belong to the guild it queries, so a production pair in the staging config (or vice versa) fails. Role IDs are guild-scoped and the two pairs are unrelated — never copy one guild's IDs into the other. This is source policy, not live binding/isolation evidence. |
| `QA_AUTH_TOKEN` | Optional secret | staging only; leave unset in dev/prod | Unset; QA route disabled | QA route requires exact `APP_URL=https://next.togetherweown.com` plus a configured token of 32-512 characters with no surrounding whitespace; a value outside that window leaves the route disabled. Generate the value randomly (32+ bytes from a CSPRNG, hex/base64-encoded). Missing/bad token or unknown identity returns 404, and failed guesses drain a per-client attempt budget (see [throttling](throttling.md)). Only gated logins spend the shared `qa-login` throttle. |
| `STAGING_VOICE_MOVE_ENABLED` | Optional runtime flag | staging only | Unset; probe disabled | Only exact `true` on the staging Web origin admits the self-move probe. See [staging voice self-move](#staging-voice-self-move). |
| `STAGING_VOICE_MOVE_MEMBER_ID` | Optional runtime fixture principal | staging only | Unset | One dedicated Discord account's canonical snowflake. QA sign-in fixture IDs are refused. |
| `STAGING_VOICE_MOVE_CHANNEL_IDS` | Optional runtime fixture destinations | staging only | Unset | Exactly two distinct canonical channel snowflakes separated by a comma, without spaces. |
| `OPS_CONTROL_TOKEN` | Optional runtime-only control bearer secret | dev: fixtures only; staging/prod: separately authorized existing bot control token | Unset; panel dark | `GET /admin/ops-overrides` requires the exact bearer (32–512 characters, no surrounding whitespace); session roles do not admit it. Unset/invalid configuration returns 404; bad bearer returns 401, and a client's rejected guesses are attempt-capped (then 429 with `Retry-After`). Only the configured HTTPS bot origin receives this bearer for a read-only `/ops/config` GET. No config file provisions it; PUT remains API-only and security-gated. See [operator panel](operator-overrides.md). |
| `QUEUE_RECONCILE_PREVIEW_ENABLED` | Optional operational flag var | staging only; leave unset elsewhere | Unset; disabled | Only exact `true`, exact staging `APP_URL`, and a valid non-QA operator ID admit the read-only preview namespace; otherwise DB-free 404. No Worker config sets this flag. Activation requires independent security review and separate authorization. |
| `QUEUE_RECONCILE_OPERATOR_ID` | Optional operational principal var (Discord snowflake) | staging only; no grant provisioned | Unset; nobody admitted | Exactly one 10–25 digit non-QA identity, plus the live session moderator bit, is required. Invalid/missing configuration disables previews; any other actor gets 403. QA tokens do not grant operational authority. |
| `SOURCE_EVIDENCE_VERIFIER_ENABLED` | Optional evidence-verifier flag var (runtime-only, never Worker config) | staging only; leave unset elsewhere | Unset; verifier inert | Only exact `true` with exact staging `APP_URL` admits the evidence path; otherwise DB-free 404. Provisioning requires separate execution authorization; teardown removes it. |
| `SOURCE_EVIDENCE_VERIFIER_TOKEN` | Evidence-verifier one-time bearer secret (runtime-only, never Worker config) | staging only; no grant provisioned | Unset; verifier inert | At least 32 characters, compared timing-safe against the `Authorization` header. Missing/short/mismatched token gets 403 without a source read. |
| `SOURCE_EVIDENCE_VERIFIER_INCIDENT_ID` | Evidence-verifier authorized incident var (runtime-only, never Worker config) | staging only; no grant provisioned | Unset; verifier inert | Canonical positive ID only, and the request path ID must equal it. Unparseable/mismatched ID gets 403 (non-canonical path IDs get 422) without a source read. |
| `SOURCE_EVIDENCE_VERIFIER_ISSUED_AT` | Evidence-verifier authorization start, epoch ms (runtime-only, never Worker config) | staging only; no grant provisioned | Unset; verifier inert | With the expiry instant it pins an issued-to-expiry window of at most one hour containing now; otherwise 403 without a source read. |
| `SOURCE_EVIDENCE_VERIFIER_EXPIRES_AT` | Evidence-verifier authorization end, epoch ms (runtime-only, never Worker config) | staging only; no grant provisioned | Unset; verifier inert | Must be after now and within the one-hour window from the issued instant; otherwise 403 without a source read. |
| `KIT_ROUTE_ADMIN_SOURCE_EVIDENCE` | Optional Kit route ownership var | Kit Worker | Unset; Hono owns source evidence | Exact `true` selects Kit for source-evidence GET, HEAD and the registered method refusals. The verifier's staging, bearer, incident and time-window gates apply in either mode. Qualify enabling separately. |
| `CSP_REPORT_SAMPLE_RATE` | Optional numeric var | dev/staging/prod | `1.0` | Absent/blank/nonfinite values fall back to 1; nonblank nonfinite values warn once per setting per isolate (name/action only, never the value). Parsed values still silently clamp to 0–1 (`parseFloat` accepts numeric prefixes). Violation sampling precedes the shared per-isolate log budget; setting 1 does not bypass that budget. Report sink remains 204. |
| `BOT_ENDPOINT_URL` | Optional bot base URL (signed actions/observations and bearer-only operator read) | dev: stub only; staging: provision separately; prod: no new access implied | None | Missing/non-HTTPS URL fails read observation closed to `bot_unreachable`; redirects are refused. The jobs Worker (`JobsEnv`) uses the same three bindings to send sync/announcement/role jobs; if any is missing the job fails terminally and alerts (`queue.failing`), never acks as success. A URL that is not bare HTTPS (another scheme, embedded credentials, query or fragment, missing host, or unparseable) sends no signed request: the job sees `bot unreachable` and retries as it would for a down bot; a 3xx answer is refused, not followed. |
| `BOT_KEY_ID` | Optional bot signing key identifier | dev/staging/prod | None | Missing ID fails observation closed; no implicit production key selection. |
| `BOT_SHARED_SECRET` | Optional signing secret | dev: fixture value; staging/prod: separately authorized secret binding | None | Missing/invalid secret fails observation closed. Never logged or substituted; one attempt, 2.5 s deadline. |
| `IGDB_GAMES_ENABLED` | Optional runtime flag | Kit and jobs Workers | Off | Only exact `true` admits verified game pages and their `/games/<slug>.md` alternates in Kit and enables the jobs Worker's scheduled catalog drain. Follow the [deals rollout](deals-operations.md#open-the-public-hub) to verify IGDB and refresh the catalog before enabling public routes. |
| `GAME_REVIEWS_ENABLED` | Optional runtime flag | Kit Worker | Off | Only exact `true`, with `IGDB_GAMES_ENABLED`, admits the review API at `/game-reviews/<slug>`: the public GET and HEAD read, the member writes and the no-JavaScript form at `/game-reviews/<slug>/form`, plus the moderator queue at `GET /admin/game-reviews`, verified support deletion at `POST /admin/game-reviews`, and decisions at `POST /admin/game-reviews/<id>`. The queue also needs `KIT_ROUTE_ADMIN`; confirm a moderator can read and decide on the same candidate before opening submissions. Turning it on also needs Privacy & Legal approval of a privacy policy update that discloses reviews and reports and aligns the retention of moderation `activity_log` rows, plus served, versioned Terms. This flag also enables the daily three-year prune for hidden reviews, undecided reports and review decisions. The policy and Terms must be served before switching on the flag ([approval in #3283](https://github.com/TogetherWeOwn/two-web-next/pull/3283#issuecomment-7400546652)). Requires migrations `1049` and `1054`; the 1033 compat packet keeps it off. |
| `DEALS_HUB_ENABLED` | Optional runtime flag | Kit and jobs Workers | Off | Only exact `true` admits the deals hub in Kit or starts direct-store price refresh on the jobs Worker. Follow the [deals rollout](deals-operations.md#open-the-public-hub) to verify prices, the affiliate disclosure and the live privacy policy before enabling the hub. |
| `GAMES_INDEX_ENABLED` | Optional runtime flag | Kit Worker | Off | Only exact `true`, together with `IGDB_GAMES_ENABLED`, admits the `/games` browse page in Kit. The shared staging and protected production catalog configs set it to `true`. |
| `GAME_PRICES_ENABLED` | Optional runtime flag | Kit Worker | Off | With `GDA_ENABLED` also on, exact `true` allows mapped game detail GETs to show up to eight recorded US Steam price changes. The page reuses the current Steam quote and requests one history page within its existing 800 ms Game Data API budget. An absent, stale, inconsistent or failed history leaves the store offers available. |
| `GAME_EXTRAS_ENABLED` | Optional runtime flag | Kit and jobs Workers | Off unless configured | The protected production catalog packet and staging enable this flag. Only exact `true` lets GET game pages read cached Steam store fields (requirements, languages, controller, Steam Deck, achievements, Steam Cloud, DLC, Metacritic). Pages never call Steam. The sole Worker that owns the ten-minute cron refreshes due rows for allowlisted games, at most 30 apps per run under the shared `steam_api_budget`. A Steam 429 blocks budgeted callers until its retry time. Confirm the cron owner at dispatch. Before the jobs handoff, Kit handles reads and refreshes together. After the handoff, the jobs Worker's production config enables refreshes. The live Twitch stream cache shares this flag; it has no page caller. |
| `GAME_RANKS_ENABLED` | Optional runtime flag | Staging Kit and jobs configs, and the protected production catalog packet | Off when unset | Production catalog reads the flag from the pinned production jobs config. Only exact `true` starts the Global game rank refresh: Steam Most Played, Top Sellers and Most Wishlisted charts once a day, and hourly catalog ranks from sampled Steam players and cached IGDB popularity. Global ranks use worldwide public sources only, never member data. The same flag starts the hourly Community ranks: Most wanted and Trending (wishlists, and wishlist adds in the last 7 days), and Owned and Played this week (consented, recently synced Steam libraries). Community ranks skip opted-out accounts, order counts rounded down to 5, and rank no game below 10 accounts. On the Kit Worker the same flag shows current ranks on `/games/<slug>` and, with `GAMES_INDEX_ENABLED`, adds the `/games` sorts Most played (Global), Top sellers (Global) and Most wanted (Community). Top sellers orders by the daily Steam Top Sellers chart position; a game Steam does not chart, or whose chart row has expired or was taken for a previous Steam app, shows no rank. Community ranks appear only as Top 100, 250, 500 or 1,000, and only on the origin where Steam linking is enabled and members can manage their opt-out. Every signed-in member on that origin can opt out under Community counts on `/profile`, with or without a Steam link. |
| `GDA_GLOBAL_RANK_ENABLED` | Optional runtime flag | Kit Worker | Off (unset) | With GDA and game ranks enabled, exact `true` lets game detail GETs request the matching game’s blended Global rank within the existing 800 ms budget. A credited snapshot up to three hours old replaces IGDB visit popularity. Otherwise the catalog ranks remain. |
| `GDA_ENABLED` | Optional runtime flag | Kit Worker, set as a secret beside `GDA_API_KEY` so a protected secret reissue turns it on or off without a new packet; jobs Worker (`false` in `wrangler.jobs.jsonc` until the key exists) | Off | Only exact `true`, with `GDA_API_URL` and `GDA_API_KEY` set, turns on the read-only Game Data API read path. `GET /games/<slug>` serves GDA's name, genres, platforms and release date. Both `GET /games/<slug>` and `GET /deals` batch distinct Steam app IDs into one price request per supported region, within the existing 800 ms deadline. A game page link that names one offer (`?offer=<store>:<productId>&region=<region>`, which Steam cards on `/deals` carry) also reads that game's prices within the same deadline and shows that offer's price, or says it is unavailable. It shows the edition and platform only when that response names them (`standard` or `deluxe`, `pc` or `console`); a listed Steam offer with no platform is PC. On such a link the page lists a store price only for the same offer (same Steam app and region), whether or not the API is on. A quote replaces a catalog offer only when it was checked within the offer's validity window; it expires 72 hours after its check or when the catalog offer expires, whichever comes first. Each field and offer falls back to the catalog when GDA fails, does not name the offer, has no usable quote or the quote has expired, with one exception: `/deals`, `/deals.md` and the sitemap drop a Steam offer that GDA names without a current price (`no_price`, `unavailable` or `stale`). A catalog offer at zero stays when GDA says `no_price`, since GDA does not price free games. After a GDA 429, subsequent page reads in the same isolate skip GDA and serve the catalog immediately. A positive `Retry-After` delay or future HTTP date sets the cooldown, capped at 60 seconds. A missing or unusable header gives a 5-second cooldown. `/deals` drops a sale when a fresh, eligible quote shows it has ended. Each page logs one `gda_read` record of mismatch labels and failure reasons. The main sitemap applies the same checks to store listings and logs `gda_sitemap_read`. `/games` uses GDA for [subscription filters](game-subscriptions.md) and logs `gda_subscription_read` page counts, timings and outcomes for uncached reads. During a rate-limit cooldown the filter reports the service as unavailable. |
| `GDA_API_URL` | Optional https URL | Kit Worker as a secret (on production, only through the protected reissue, which requires the production Game Data API origin); jobs Worker as a secret ([jobs-handoff.md](jobs-handoff.md#price-alert-bindings)) | Unset | The Game Data API origin for this environment. Unset or non-https leaves the client off. |
| `GDA_API_KEY` | Optional server secret | Kit Worker and jobs Worker, with the TWO web account's key for each environment | Unset | A missing key leaves the client off. Game lookups need the key of TWO web's metered `internal` account (the `display` entitlement); other plans get 403 on game lookups. Sent only as a bearer header to `GDA_API_URL`; never logged. |
| `GAMES_FILTERS_ENABLED` | Optional runtime flag | Kit Worker | Off | Only exact `true`, with the browse page enabled, admits `/games` filter and preset parameters and the critic, soonest and price sorts. Price filters also need `DEALS_HUB_ENABLED`. The `deck=verified` filter also needs `GAME_EXTRAS_ENABLED` and matches the cached Verified rating for the game's current Steam app ID. Production inherits the live flag at deploy time. Title search works independently of this flag. |
| `GAMES_COLLECTIONS_ENABLED` | Optional runtime flag | Kit Worker | Off | Only exact `true`, with `IGDB_GAMES_ENABLED`, `GAMES_INDEX_ENABLED` and `GAMES_FILTERS_ENABLED`, makes the non-empty, bare first page of each indexed `/games?preset=` collection and each allowlisted IGDB `/games?genre=` genre, in its canonical encoding, indexable with its own title, description and `CollectionPage` JSON-LD. The flat sitemap lists `/games` and the non-empty indexed collections. Game pages link their catalog genres to the allowlisted genre pages. The price collections (`free`, `under-5`, `under-10`) also need `DEALS_HUB_ENABLED`. The `preorders` preset requires deals and stays browse-only. The shared staging and protected production catalog configs set this flag to `true`. |
| `DEALS_PRODUCT_MAP` | Optional JSON product map | Jobs Worker | None | Maps verified product IDs to allowed catalog game IDs. Missing or oversized input fails enabled refresh. |
| `IMPACT_ACCOUNT_SID` | Optional account identifier | Jobs Worker | None | Required when refreshing mapped Humble offers. Sent only to the fixed Impact API. |
| `IMPACT_AUTH_TOKEN` | Optional secret | Jobs Worker | None | Required when refreshing mapped Humble offers. Provision as a Worker secret for the appropriate environment. |
| `IMPACT_HUMBLE_CATALOG_ID` | Optional catalog identifier | Jobs Worker | None | Required when refreshing mapped Humble offers. Constrains the product source to the verified catalog. |
| `IMPACT_HUMBLE_CAMPAIGN_ID` | Optional campaign identifier | Jobs Worker | None | Required when refreshing mapped Humble offers. The job drops products and tracking links outside the configured campaign. |
| `TWO_GAME_FEED_URL` | Optional merchant feed URL | Jobs Worker | None | Used only when 2Game is enabled and products are mapped. The job rejects URLs outside the approved merchant hosts. |
| `TWITCH_CLIENT_ID` | Optional Twitch app identifier | Jobs Worker; Kit Worker for live streams | None | Identifies the Twitch app for client-credentials token issuance, IGDB batch requests and Helix stream reads. Required when the jobs catalog drain is enabled, and on the Kit Worker when `GAME_EXTRAS_ENABLED` shows live streams. |
| `TWITCH_CLIENT_SECRET` | Optional secret | Jobs Worker; Kit Worker for live streams | None | Required when the jobs catalog drain is enabled, and on the Kit Worker when `GAME_EXTRAS_ENABLED` shows live streams. Used only at the fixed Twitch token endpoint. Provision separately per environment as a Worker secret. |
| `LEADERBOARD_SYNC_ENABLED` | Optional runtime flag | Unset by default | Off | Exactly `1` enables the signed Web-to-Bot preference mirror for Kit profile writes when the Bot bindings and receiver are enabled. Activation requires `KIT_ROUTE_PROFILE_WRITES=true`. The 1033-compatible build keeps it off. Compare saved Web and Bot preferences at activation and after sync incidents because a later save can clear an expired intent. Correlate `Profile saved but leaderboard preference sync failed.` by the validated request ID when available. |
| `STEAM_LINKING_ENABLED` | Optional runtime flag | Kit web and jobs Workers | Off by default (`false` in tracked production configs) | Exactly `true` enables Steam endpoints, owner profile controls and opted-in sync after Privacy v10 is live. On the configured origin, Kit then serves GET and HEAD `/profile` for all members. Hono still handles profile saves unless `KIT_ROUTE_PROFILE_WRITES=true`. Disabling Steam on the web Worker returns `/profile` reads to Hono and the Steam endpoints to 404. Disabling Steam on the jobs Worker stops scheduled sync. Confirm that the policy is live and the Steam schema is applied through the protected release path before production activation. |
| `ACCOUNT_GAME_LISTS_ENABLED` | Optional runtime flag | Kit web Worker | Off by default (unset) | Exactly `true`, with `IGDB_GAMES_ENABLED` and `STEAM_LINKING_ENABLED` also `true`, enables `POST /account/games` for members and the account game lists on the owner's Kit `/profile`. A build that forces the catalog off (the 1033 compat build) keeps them off whatever the flags say. A wishlist address with a selected offer saves that edition separately. It requires Game Data API confirmation on save. Reading and removing saved editions work without Game Data API or a linked Steam account. Saved editions and ignore entries stay private and never count toward any ranking. Wishlist entries are private account data. The global ranks come only from outside sources (Steam and IGDB) and never use them. The community ranks "Most wanted" and "Trending in the community" do count wishlists, without names or IDs, in `src/games/community-ranks.ts`: a game needs at least 10 counted members, counts round down to a multiple of 5, trending covers the last 7 days, and members who opted out of community game counts are left out. The same flag lets anyone, signed in or not, save the edition chosen on a game page to a signed `__Host-two_guest_games_<store>_<product>` cookie per saved edition (365 days after that save, at most about 3.8 KB together) through `POST /saved-games`, lists those saves on game pages and the owner's `/profile`, and offers to copy them to the account wishlist. Policy Version 16 lists that cookie. A Privacy and Legal Officer check must clear before activation. |
| `ACCOUNT_PRICE_ALERTS_ENABLED` | Optional runtime flag | Kit web Worker | Off by default (unset) | Exactly `true`, with the account game lists on, lets a member set or clear a price alert (a USD target price and email and/or Discord DM) on their own wishlist entry through `POST /account/games`. The owner's Kit `/profile` offers Discord alerts and, when the relay and retention are configured, email enrollment. Saving an email alert requires a confirmed address. Members can withdraw email consent from the profile while the game lists are on, including when email delivery is paused. Games without a Steam app ID get no save form, and saving an alert on one is refused, since delivery never prices them. Saving an alert also asks this Worker's Game Data API client for the game's US Steam price and is refused unless GDA tracks the app, so while `GDA_ENABLED`, `GDA_API_URL` or `GDA_API_KEY` is missing here, or GDA fails, no alert can be saved; clearing one never asks. The profile lists an alert on an app GDA reports as not tracked with the games that have no Steam listing (no save form, clearing still offered); if that one batch check fails, the profile shows alerts as stored. Discord delivery runs on the Worker that runs the 10-minute cron, and needs this flag, the account list flags, `DISCORD_BOT_TOKEN`, a numeric `DISCORD_GUILD_ID`, `GDA_ENABLED`, `GDA_API_URL` and `GDA_API_KEY` and `ALERT_STOP_SECRET` all on that Worker; otherwise it stays off silently. Each invocation of the first cron of a UTC hour, after the Steam sync (even a failed one), checks GDA's US Steam price for up to 40 alerted games and sends up to 50 current members one Discord DM each for their alerts at or above that price. Members are taken in random order. For each, it opens the DM channel, then confirms with Discord that they are still in the guild (Unknown Member skips them), then sends one message, bounded to 3 seconds and with link previews suppressed, without locking any member or alert row. The alerts the DM names lose their Discord channel (and are cleared unless the member also chose email) when Discord accepts it, refuses it with code 50007, or the message request fails without a response or with a 5xx (the run then stops). Unknown Member, Unknown User (10013), no mutual guild (50278) or a refusal when opening the DM channel (including 50007) keeps the alert and the run goes on; any other failure keeps it and stops the run. A run starts no new price check or member 10 minutes after the handler began. Duplicate invocations never resend a cleared alert but can each DM a member about different games. Each DM names only each game, its US Steam price and its Steam store link, then a stop link (`/alerts/stop?t=`) that will turn off all of the member's alerts without sign-in after the member submits the stop form. Email enrollment requires `ACCOUNT_GAME_RETENTION_ENABLED` and `PRICE_ALERT_MAILER`. See the [email delivery requirements](jobs-handoff.md#email-delivery) for cron bindings and activation. A Privacy and Legal Officer check must clear before activation. |
| `ACCOUNT_GAME_RETENTION_ENABLED` | Optional runtime flag | Worker that owns the daily prune cron | Off by default (unset) | Exactly `true` enables the 12 UTC calendar month inactivity prune for wishlists, saved editions, alert fields and confirmed addresses. Unconfirmed alert addresses expire after seven days at the next daily prune, whatever its value. Inactivity deletion requires the [verified recording start](jobs-handoff.md#establish-the-account-retention-start) and a member date. Sign-in records the date even with the flag off. To turn it off, deploy exactly `"false"`. Removing it keeps the deployed value. Follow [the rollback steps](jobs-handoff.md#roll-back-past-the-sign-in-dates) before older code runs. It runs independently of the delivery flag. Follow the [privacy and release gates](jobs-handoff.md#before-flag-on) before activation. |
| `ALERT_STOP_SECRET` | Optional secret | Cron Worker that delivers price alerts; the Kit web Worker serving the stop page | Unset (delivery stays off) | Generate it from at least 32 cryptographically random bytes (for example `openssl rand -base64 32`), only for this purpose; the code refuses values under 32 characters but cannot judge their randomness, and a guessable value would let anyone holding a stop URL read the Discord ID sealed in it. Derives the AES-GCM key for Discord stop links and signs purpose-specific email confirmation and unsubscribe links. The links carry no email address or readable Discord ID. Use a distinct value per environment (staging and production never share one, so a staging link cannot open in production), the same on that environment's sending and stop-page Workers. The stop page stays available while this secret is configured, even if price alerts are switched off. Rotating it retires every stop link already sent. Never commit it. Set it on the jobs Worker with `wrangler secret put ALERT_STOP_SECRET --config wrangler.jobs.jsonc` plus `--env=""` (staging) or `--env production`, and on the staging web Worker with `--config web/wrangler.staging.jsonc`. On the production web Worker, use the protected `provision_secrets` path in [Secret rotation pointer](runbook.md#secret-rotation-pointer-procedure-only); a direct secret write strips the commit tag. |
| `PRICE_ALERT_MAILER` | Optional Worker service binding | Kit web and cron Workers | Unbound | Receives scheduled alerts at `POST https://price-alert-mailer/send` with `{to, subject, text}` and confirmation requests at `POST https://price-alert-mailer/confirm` with `{to, subject, text, confirmation}`. The `confirmation` object contains a registration ID and keyed member and recipient digests. The relay must atomically admit at most three confirmation attempts per member and recipient and 60 across the site in any 24 hours, with at least one hour between attempts for the same recipient. The site strips plus tags and normalizes Gmail dot and domain aliases for the quota only. Charge before sending, including ambiguous sends, and keep only keyed quota data for the required window. Refuse exhausted quotas with 429 and a permanently rejected recipient with 422. A 2xx accepts the submission, and a 5xx or timeout may have sent. Bind only after tests verify admission quotas and suppression after withdrawal from an unsolicited registration, and Privacy & Legal verifies that recipient addresses and signed-link queries stay out of retained logs and traces. Apply migration 1055, then keep account retention enabled for email enrollment, delivery and the 12-month inactivity prune. The seven-day pending email expiry does not need it. |
| `STEAM_WEB_API_KEY` | Optional server secret | Kit web and jobs Workers, with a separate key in each environment | Unset | A missing key disables library sync while linking and removal remain available. The sync API returns 503 and the jobs Worker skips Steam. Library requests require stored opt-in. CI uses a synthetic key and transport. |
| `FEATURED_IMAGE_HOSTS` | Optional public var (comma-separated exact DNS hosts) | dev/staging/prod | Main and Kit staging Wrangler: blank; Discord CDN always allowed | Additional approved HTTPS image hosts (e.g. `images.unsplash.com`), shared by admin validation, rendering and CSP. Invalid, IP/private/reserved names are ignored; server CSP construction warns once per setting per isolate about ignored nonblank entries (name/action only, never entries). Valid entries remain allowed; blank entries and unset/blank lists stay silent. No wildcard or subdomain expansion. Unapproved remote images are rejected on writes and suppressed on reads. See [image policy](../README.md#image-and-frame-policy). |
| `FREEZE_BANNER_ENABLED` | Optional flag var | dev/staging/prod | Off | Only exact `true` or `1` renders the cutover freeze banner; unset or anything else leaves pages byte-identical. Needs `FREEZE_BANNER_DATES` too — the flag alone never renders. |
| `FREEZE_BANNER_DATES` | Optional public var | dev/staging/prod | Unset; no banner | Human freeze window carried verbatim into the cutover freeze banner (e.g. `12–14 Oct UTC`). HTML-escaped before render; blank means no banner even when the flag is on. |
| `KIT_PARITY_FIXTURE_ADMIN_ATTENDANCE` | Optional flag var for the generated Kit parity Worker | HTTP loopback fixture with synthetic data only | Unset | Only exact `true` with an HTTP loopback `APP_URL` selects the moderator-only GET `/admin/attendance` document. The preview uses one fixed synthetic Echo and performs no attendance store reads. Leave unset in deployed Workers. |
| `KIT_PARITY_FIXTURE_ADMIN_DASHBOARD` | Optional flag var (runtime-only, never deployed Worker config) | local Kit parity fixture with disposable data only; leave unset in deployed dev/staging/prod | Unset; the shipped manifest keeps GET /admin on Hono | Only exact `true` with an HTTP loopback `APP_URL` enables GET `/admin`, GET `/admin/reconciliation`, GET `/admin/reconciliation/:key`, and the moderator-only audited POST `/admin/reconciliation/:key` on the generated fixture Worker. The POST records a resolution in the backing database. Deployed route ownership is unchanged. |
| `KIT_PARITY_FIXTURE_EVENT_DETAIL` | Optional flag var (runtime-only, never Worker config) | local Kit parity fixture only; leave unset in dev/staging/prod | Unset; the shipped manifest keeps the live event detail (GET /e/:key) on Hono | Only exact `true` on a generated worker whose `APP_URL` is an http loopback enables the detail in the fixture manifest (`fixtureManifestFor`); any other value or a non-loopback/deployed `APP_URL` leaves the shipped manifest untouched. Enabling the shipped entry is the separate RSVP-companion rollout. |
| `KIT_PARITY_FIXTURE_JOIN` | Optional flag var (runtime-only, never Worker config) | local Kit parity fixture only; leave unset in dev/staging/prod | Unset; the browser Worker uses the shipped read entries | Only exact `true` with an HTTP loopback `APP_URL` can override the GET `/join` and `/auth/recover` entries in the fixture manifest; deployed ownership is unchanged. |
| `KIT_PARITY_FIXTURE_MEMBER_BOARD` | Optional flag var (runtime-only, never Worker config) | local Kit parity fixture only; leave unset in dev/staging/prod | Unset; the shipped manifest owns the member board on Kit (the fixture flag is redundant for this entry) | Only exact `true` on a generated worker whose `APP_URL` is an http loopback enables the board in the fixture manifest (`fixtureManifestFor`); any other value or a non-loopback/deployed `APP_URL` leaves the shipped manifest untouched. Returning the shipped entry to `enabled: false` restores Hono ownership as the rollback. |
| `SSR_CAPTURE_FIXTURE` | Optional flag var (runtime-only, never Worker config) | generated local capture build only; leave unset in dev/staging/prod | Off | Only exact `true`, a local-only compile-time build gate, a canonical HTTP loopback `APP_URL`, and a matching request URL origin enable the fixed display snapshot. Deployed builds cannot activate it through bindings or request input. Unsupported capture rows fail qualification; auth, expiry, writes, jobs, database time and cache TTLs stay real. See [SSR capture clock](ssr-capture-clock.md). |
| `WEBMCP_PILOT_ENABLED` | Optional flag var | dev/staging: opt-in; prod: keep disabled pending separate authorization | Off | Only exact `true` or `1` injects the model-context island on the four pilot pages (`/`, `/events`, `/e/:key`, `/join`); unset or anything else leaves pages byte-identical. Reads no session, cookie or database, so it adds no session-dependent markup of its own: every viewer gets the same island. |
| `E2E_PUBLIC_READ_BUDGET` | Optional positive-integer var (CI loopback workers only) | `e2e/wrangler.jsonc` and the generated Kit fixture (`ci/kit-worker-dev.mjs`) only; leave unset in dev/staging/prod | `60` | Absent/blank/invalid/nonpositive values keep the production 60; nonblank invalid values warn once per setting per isolate (name/action only, never the value). Both loopback workers set `600` so the sequential suites stop tripping the shared off-edge `anon` bucket. No deployed config sets this var. |
| `AGENT_DB` | Optional connection-string binding | dev: test injection; staging/prod: leave unbound so ingress shares the public events database | Unbound in Wrangler; falls back to the shared web database (`DATABASE_URL`, then `DB`) | When bound it overrides the shared database for ingress only (grants/audits/replays and events must then live there). Unbound with no shared database returns 503 `ingress_unavailable`; DB execution failures return 500 and never fail over. |
| `AGENT_EVENTS_ENABLED` | Optional flag var | dev/staging: opt-in; prod: keep disabled pending separate authorization | Off | Only exact `true` or `1` enables ingress; otherwise 404 `ingress_disabled`. |
| `AGENT_EVENTS_CALLER_AGENT_ID` | Optional caller allowlist var | dev/staging: admitted caller; prod: no production grant implied | Empty; nobody admitted | Unset/wrong caller denies grants with 403 `wrong_caller`. |
| `AGENT_EVENTS_GUILD_ID` | Optional admitted guild var | dev/staging: staging guild; prod: no production grant implied | Code: staging guild `1545644954272137297` when absent/empty | A grant for another guild is denied with 403. Independent of web `DISCORD_GUILD_ID`. |
| `AGENT_EVENTS_PRODUCTION_GUILD_ID` | Optional production-audience identifier var | dev/staging/prod | Code: production guild `326474832151838730` when absent/empty | Labels denied production-audience grants `production_guild`; does not enable production ingress. |
| `AGENT_EVENTS_ROUTE_PER_MINUTE` | Optional positive-integer var | dev/staging/prod | `60` | Absent/blank/invalid/nonpositive values use 60; nonblank invalid values warn once per setting per isolate (name/action only, never the value). Outer shield over budget still returns 429 with Retry-After. |
| `SYNC_EVENT_QUEUE` | Required Queue producer binding (`JobsEnv`) | dev: local Queue; staging/prod: provisioned Queue | Main Wrangler: `two-sync-event`; local config: `two-sync-event-local` | Admin/JSON event and RSVP writes plus reconciliation use tracked sends with a unique lock and 10-second debounce; no in-memory production fallback. Missing/failing queue prevents sends; committed dirty revisions remain recoverable. The jobs worker consumes these sends through the live bot HTTP client (`botClientFor` in `src/jobs/worker.ts`). |
| `INTERNAL_ACTION_QUEUE` | Required Queue producer binding (`JobsEnv`) | dev: local Queue; staging/prod: provisioned Queue | Main Wrangler: `two-internal-action`; local config: `two-internal-action-local` | Declared/configured but no consumer reads this producer property in current source; both configured queue consumers share the Worker dispatch path. No application-side default. |
| `HYPERDRIVE` | Optional Hyperdrive legacy alias (`JobsEnv`) | dev/staging/prod | Unbound in Wrangler | Jobs use this only when nonempty `DATABASE_URL` and `DB.connectionString` are both absent/empty. With no usable database source, job DB selection throws. No retry fallback after a connection error. |
| `KIT_ROUTE_ARCHIVE` | Optional Kit route-rollout var | staging; production selector is default-off | Kit staging and production configs: `false`; missing or malformed keeps Hono | Only exact `true` and an enabled manifest entry allow Kit at `/events/past`. Staging's `archive` and `archive-static` families set this flag. Production additionally requires the exact canonical `APP_URL` and request origin and admits only the document GET. This does not activate production routing. |
| `KIT_ROUTE_STATIC` | Optional Kit route-rollout var | staging; production selector is default-off | Kit staging and production configs: `false`; missing or malformed keeps the static leaves on Hono | Requires exact `true` and `KIT_ROUTE_ARCHIVE=true`. On the exact staging origin, the `archive-static` family sets both flags for `/about`, `/faq`, and exact document GETs for `/privacy` and `/rules` (each gated by its staging readiness switch). The production selector admits only document GETs for `/about` and `/faq`, with the same origin and manifest checks as the archive. |
| `KIT_ROUTE_EVENTS` | Optional staging route-rollout var | staging only; leave unset in dev/prod | `web/wrangler.staging.jsonc`: `false`; missing or any other value defaults to Hono | Only exact `true` on the exact staging origin enables the Kit events list at `/events` through its GET manifest entry. The `events`, `events-join`, `events-home`, and `ember-pages` dispatch choices set this flag. `events` selects only the list; `events-join` selects the list and `/join` only; `events-home` selects the list and `/` only. None enables the archive, static pages, or `/e/:key`. |
| `KIT_ROUTE_HOME` | Optional staging route-rollout var | staging only; leave unset in dev/prod | `web/wrangler.staging.jsonc`: `false`; missing or any other value defaults to Hono | Only exact `true` with the exact staging `APP_URL` and an enabled `GET /` manifest entry selects Kit. The `home`, `events-home`, and `ember-pages` dispatch choices set this flag. |
| `DISCORD_LIVE_SOCKET_ENABLED` | Optional live socket var | Unset in shipped Wrangler configs | Disabled unless exactly `true` | Controls the installed `/api/discord-live/v1` upgrade and the public count island on Kit home. Guests and signed-in non-members can also see the community count on published, upcoming or ongoing Kit event detail. The socket still requires valid ingress bindings, source and admission proof. The flag does not change route ownership or enable member rooms or self-move. |
| `KIT_ROUTE_JOIN` | Optional staging route-rollout var | staging only; leave unset in dev/prod | `web/wrangler.staging.jsonc`: `false`; missing or any other value defaults to Hono | Only exact `true` with the exact staging `APP_URL` and an enabled `GET /join` manifest entry selects Kit. The `join`, `events-join`, and `ember-pages` dispatch choices set this flag. Join OAuth follows `KIT_ROUTE_AUTH`. |
| `KIT_ROUTE_EMBER_PAGES` | Optional Kit route-rollout var | production apex and isolated cutover Worker | Kit production config: `false` | Exact `true` enables Home, Events and Join document GETs and the same-origin Events fragment. Dispatch XFS qualification on `main` with `qualify_cutover: true` and `cutover_profile: ember`. Pause automatic promotion and run `deploy-production` in `hono` mode, then in `ember` mode with the same SHA and pin and the serving Hono UUID as `cutover_undo_version`. Undo through `rollback-production` with Hono as `version_id` and Ember as `expected_current_version_id`. [Production release gate](operations/03_release.md#production-release-gate). |
| `KIT_ROUTE_AUTH` | Optional Kit route-rollout var | Kit Worker | Unset in deployed configurations | Only `true` selects Kit for the auth service pairs in the [Kit route map](kit-route-map.md#browser-authentication-endpoints), including Join OAuth. The QA POST also requires the canonical staging configuration and the existing QA credentials. Both owners share signed cookies and one-time OAuth state. [Production activation requires separate approval](operations/03_release.md#production-release-gate). |
| `KIT_ROUTE_FEEDS` | Optional Kit route-rollout var | Kit Worker | Unset in deployed configurations | Only `true` selects Kit for GET and HEAD on `/events.ics`, `/events.rss`, Hono-matched per-event ICS paths and `/events.json`. Missing or any other value sends these reads to Hono. Calendar and RSS responses can remain fresh for up to five minutes after rollback. Successful JSON responses use `private, no-cache`. [Production activation requires separate approval](operations/03_release.md#production-release-gate). |
| `KIT_ROUTE_EVENT_JSON` | Optional Kit route-rollout var | Kit Worker | Unset in deployed configurations | Only `true` selects Kit for GET and HEAD on single-segment `/events/<key>` JSON reads. The route retains the non-rotating session check and private cache policy. Feed paths use their own flag. |
| `KIT_ROUTE_PUBLIC_API` | Optional Kit route-rollout var | Kit Worker | Unset in deployed configurations | Only `true` selects Kit for GET and HEAD on `/api/public/events`, `/api/public/events/<key>`, `/api/public/community`, `/api/public/join` and `/openapi.json`. Fresh cached responses can survive rollback for up to one minute on the API and up to an hour on OpenAPI. |
| `KIT_ROUTE_HOTZONE_SIGNAL` | Optional Kit route-rollout var | Kit Worker | Unset in deployed configurations | Only `true` selects Kit for generic Hotzones signal refusals on GET and HEAD. Clearing the binding restores Hono for those refusals. The three concrete signal selectors have their own ownership. |
| `KIT_ROUTE_MCP` | Optional Kit route-rollout var | Kit Worker | Unset in deployed configurations | Only `true` selects Kit for POST and OPTIONS on exact `/mcp`. Clearing the binding restores Hono. [Production activation requires separate approval](operations/03_release.md#production-release-gate). |
| `KIT_ROUTE_EVENT_MARKDOWN` | Optional Kit route-rollout var | Kit Worker | Unset in deployed configurations | Only `true` selects Kit for GET and HEAD on `/events.md` and paths matching Hono's `/e/:file{.+\.md}` suffix route. Clearing the binding restores Hono, subject to the existing five-minute public cache lifetime. [Production activation requires separate approval](operations/03_release.md#production-release-gate). |
| `KIT_ROUTE_SEO` | Optional Kit route-rollout var | Kit Worker | On in shared staging and in the protected production catalog profile | Only `true` selects Kit for GET and HEAD on `/robots.txt` and `/sitemap_index.xml`. Missing or any other value sends these reads to Hono. Successful responses keep `public, max-age=3600`. Fresh cached responses can survive the flag being cleared for up to an hour. [Production activation requires separate approval](operations/03_release.md#production-release-gate). |
| `KIT_ROUTE_SECURITY_TXT` | Optional Kit route-rollout var | Kit Worker | Unset in deployed configurations | Only `true` selects Kit for trusted GET and HEAD on `/.well-known/security.txt`. Missing or any other value leaves Hono in charge. Successful responses keep `public, max-age=3600`. Fresh cached responses can survive clearing the flag for up to an hour. [Production activation requires separate approval](operations/03_release.md#production-release-gate). |
| `KIT_ROUTE_STATIC_TEXT` | Optional Kit route-rollout var | Kit Worker | Unset in deployed configurations | Only `true` selects Kit for exact GET and HEAD on [the static text and vanity endpoints](kit-route-map.md#static-text-and-vanity-redirects). Fresh Markdown responses can survive clearing the flag for up to an hour. Vanity redirects are uncacheable. [Production activation requires separate approval](operations/03_release.md#production-release-gate). |
| `KIT_ROUTE_MEMBERS_NOT_FOUND` | Optional Kit route-rollout var | Kit Worker | Unset in deployed configurations | Only `true` selects Kit for the [retired directory 404s](kit-route-map.md#retired-members-directory-paths). Clearing it restores Hono on the next request. |
| `KIT_ROUTE_ADMIN` | Optional Kit route-rollout var | Kit Worker | Production candidate: `false` | Exact `true` selects the admin routes, including featured delete and unpublish and the legacy featured and event bookmarks, on canonical staging or HTTP loopback. The apex and isolated cutover Workers also require `KIT_ROUTE_EMBER_PAGES=true`. Qualify through the XFS `admin` profile and deploy through protected `deploy-production` with `cutover_mode: admin`, the exact staging pin and the serving Ember UUID with admin off. Set `cutover_undo_digest` to that release’s accepted Ember manifest digest. [Production release gate](operations/03_release.md#production-release-gate). |
| `KIT_ROUTE_ADMIN_QUEUE_PREVIEW` | Optional Kit route-rollout var | Kit Worker | Unset | Exact `true` gives Kit the literal GET `/admin/queue/failed/:id/preview` on canonical staging or HTTP loopback. Leave unset in deployed Workers until separately qualified. Preview admission still requires its own enable flag, the canonical staging `APP_URL` and request origin, and the dedicated moderator principal. A loopback-owned request returns 404 `preview_disabled` because it cannot meet the staging origin requirements. |
| `KIT_ROUTE_PROFILE_WRITES` | Optional Kit route-rollout var | Kit Worker | Unset in deployed configurations | Only `true` selects Kit for trusted PATCH and POST on a single-segment `/members/:user`. Clearing the flag restores Hono on the next write. [Production activation requires separate approval](operations/03_release.md#production-release-gate). |
| `KIT_ROUTE_OPS` | Optional Kit route-rollout var | Kit Worker | Unset in deployed configurations | For literal GET and HEAD `/up` and `/version` and POST `/csp-reports`, `/__probe/alert`, `/__probe/voice-move` and `/__probe/voice-move/session`, Kit owns canonical staging with this variable unset or exactly `true`. Set `false` for Hono rollback. HTTP loopback requires `true`. The apex and isolated cutover origins use `KIT_ROUTE_EMBER_PAGES`. The alert probe admits authenticated QA calls only on canonical staging. Both voice probes require `STAGING_VOICE_MOVE_ENABLED=true` and the exact staging origin under either owner. [Production activation requires separate approval](operations/03_release.md#production-release-gate). |
| `KIT_ROUTE_AGENT_EVENTS` | Optional Kit route-rollout var | Kit Worker | Unset in deployed configurations | Only `true` selects Kit for exact POST `/api/agent-events`. Clearing the flag restores Hono. `AGENT_EVENTS_ENABLED` still controls ingress independently. [Production activation requires separate approval](operations/03_release.md#production-release-gate). |
| `KIT_ROUTE_EVENT_WRITES` | Optional Kit route-rollout var | Kit Worker | Unset in deployed configurations | Only `true` selects Kit for RSVP and the moderator event JSON writes. The existing session, origin, body limits and queue apply. Clearing the flag returns ownership to Hono. [Production activation requires separate approval](operations/03_release.md#production-release-gate). |
| `KIT_ROUTE_ADMIN_QUEUE_REDISPATCH` | Optional Kit route-rollout var | Canonical staging Kit Worker only | Unset; Hono owns the POST | Exact `true` selects Kit for the literal `POST /admin/queue/failed/:id/redispatch` route. The existing operational flag, explicit origin and operator checks still apply. Clearing the binding returns ownership to Hono. |
<!-- config-docs:end -->

While the production archive and static page opt-ins are active, their responses use
`Cache-Control: private, no-store` so a cached Kit document cannot outlast a
flag rollback. A Hono response cached before opt-in can still be served until
its existing freshness lifetime ends. With the opt-ins off, Hono retains its
normal cache policy.

### Games title search

Whenever the Games index is enabled, `/games?q=` matches a literal substring of a published title, ignoring case. The trimmed query can be up to 80 UTF-16 code units. A blank query returns to the ordinary browse URL. Search results send `X-Robots-Tag: noindex, follow`.

### Staging voice self-move

`POST /__probe/voice-move` requires a staging `Origin`, the dedicated Discord member's current session, and JSON with only `channel_id` (4 KiB cap).
Set `BOT_ENDPOINT_URL` to `https://two-bot-next-staging.5150.workers.dev`. An outside-fixture source yields unconfirmed 502 without retry.

`POST /__probe/voice-move/session` shares the staging flag, exact `Origin`, and 4 KiB cap. Submit
`discord_id` and ordered `channel_ids` as JSON assertions. The probe only reads the exact live
bearer and fresh membership. A match returns `matched`, `observed_at`, and the `revision` from `/up` metadata.

Live qualification needs the dedicated account, two fixture channels, verified occupancy and
Connect permissions, and an exclusive staging window with the [Bot lease opt-in](https://github.com/TogetherWeOwn/two-bot-next/pull/2427).
At teardown, clear the Web settings and verify Web refusal and Bot OFF after lease release.

### `SESSION_SECRET` strength and rotation

The floor is **at least 32 characters as configured, with no leading or
trailing whitespace** (enforced by `/up` readiness, implemented in
[`src/up-config.ts`](../src/up-config.ts)). Generate with 32+ random bytes,
for example `openssl rand -base64 48` (64 characters), `openssl rand -base64
32` (44 characters with padding), or `openssl rand -hex 32` (64 characters).
Length is the floor for randomly generated secrets; no entropy estimator
runs. Only secret **names** appear in this file, PRs, logs and command
arguments; never paste a value.

Rehearse rotation on staging with a staging-only replacement:

1. Use `wrangler whoami` to verify the approved staging account and confirm the
   [staging target](runbook.md#deploy-and-record-the-rollback-pointer). Generate
   the replacement secret on the operator machine.
2. From the repository root, run
   `wrangler secret put SESSION_SECRET --config web/wrangler.staging.jsonc`.
   The command deploys the staging Worker immediately.
   Both the old and the replacement satisfy the floor, so `/up` stays
   ready throughout the swap.
3. Confirm `GET /up` answers 200 with no `config` key before and after.
4. Sessions signed under the previous secret stop verifying and degrade
   to guest state; affected members simply sign in again via Discord
   OAuth. There is no dual-secret overlap (session-format changes are
   out of scope), so prefer low-traffic windows. No data migration runs.
5. Confirm no log line carries a value: readiness diagnostics name the
   secret and the requirement, never the value.

For production, follow the [secret rotation runbook](runbook.md#secret-rotation-pointer-procedure-only).

## Tail Worker inventory

The Tail pager returns silently when its optional configuration is absent,
so this marked table is machine-checked separately from the app inventory.
Keep exactly one row for each Tail `TailEnv` key, Tail Wrangler var, Tail
worker service name, app `tail_consumers` service and accepted app script
name. Secret names only, never values. Named Tail environments are listed
explicitly because Wrangler never inherits top-level vars (or
`tail_consumers`) into a named environment.

<!-- tail-config-docs:start -->
| Name | Kind | Environments | Default | Failure behaviour |
| --- | --- | --- | --- | --- |
| `UPTIME_URL` | Optional public var (Tail) | tail staging/prod (top-level + `env.production`, not inherited) | Tail config staging: `https://next.togetherweown.com/up`; production: `https://togetherweown.com/up` | Unset `UPTIME_URL` makes `scheduled()` return early with no probing work at all. A missing production row silently leaves the production prober with nothing to probe. |
| `OPS_ALERT_WEBHOOK_URL` | Optional secret (Tail; name only) | tail staging/prod (installed separately per environment) | None; install with `wrangler secret put` on the Tail Worker, never in a file | Missing/invalid webhook makes both `tail()` and `scheduled()` return early with no parsing, logging or outbound work. A missing production binding deploys successfully but pages nothing. |
| `ALERT_AGGREGATOR` | Optional Durable Object binding (Tail) | tail staging/prod (top-level + `env.production`, not inherited) | Tail config `AlertAggregator` class, migration tag `v1` (`new_sqlite_classes`) in both environments | Missing/failing binding falls back to per-isolate aggregate counts and health windows: spikes across isolates may page late or not at all, but per-fingerprint paging is unaffected. A missing production block silently leaves production aggregation per-isolate. |
| `two-web-next-alerts` | Tail worker name / app `tail_consumers` service | tail staging | Tail config name `two-web-next-alerts`; Kit staging config and jobs config each declare `tail_consumers` service `two-web-next-alerts` | A missing or mismatched staging consumer detaches the Tail pager: app deploys may fail on a missing target, or staging traces never reach the pager. |
| `two-web-next-alerts-production` | Tail worker name / app `tail_consumers` service | tail production | Tail `env.production` name `two-web-next-alerts-production`; app `env.production` `tail_consumers` service `two-web-next-alerts-production` | A missing or mismatched production consumer silently leaves production traces unpaged; `tail_consumers` are not inherited from the top level. |
| `two-web-next` | App script name accepted by Tail (`APP_SCRIPT_NAMES`) | app staging web (Tail accepts) | Tail `APP_SCRIPT_NAMES` includes `two-web-next` | Traces from an undocumented script name are ignored by `tail()`; paging for that Worker is silently disabled. Never match by prefix. |
| `two-web-next-production` | App script name accepted by Tail (`APP_SCRIPT_NAMES`) | app production (Tail accepts) | Tail `APP_SCRIPT_NAMES` includes `two-web-next-production` | Production traces arrive under the production app name; without this exact entry production pages are silently ignored. |
| `two-web-jobs` | App script name accepted by Tail (`APP_SCRIPT_NAMES`) | app staging jobs (Tail accepts) | Tail `APP_SCRIPT_NAMES` includes `two-web-jobs`; jobs top-level `tail_consumers` service `two-web-next-alerts` | Jobs traces arrive under the jobs app name; without this exact entry staging queue/cron failures page nothing. Never match by prefix. |
| `two-web-jobs-production` | App script name accepted by Tail (`APP_SCRIPT_NAMES`) | app production jobs (Tail accepts) | Tail `APP_SCRIPT_NAMES` includes `two-web-jobs-production`; jobs `env.production` `tail_consumers` service `two-web-next-alerts-production` | Production jobs traces arrive under the production jobs app name; without this exact entry production queue/cron failures page nothing. Never match by prefix. |
<!-- tail-config-docs:end -->

### CSP report log budget

`POST /csp-reports` has no session, auth or database dependency. All sink paths
return an empty, no-store `204`, including suppressed logs; there is no `429` or
`Retry-After`. Body size and read deadlines still apply.

One token bucket per Worker isolate permits a burst of 20 warnings and refills
one token every 3 seconds (20 per minute), capped at 20 stored tokens. Valid
violation reports, sampled-in malformed reports, sink-failure diagnostics and
`csp.report.dropped_oversize` warnings share this budget, so no input shape
bypasses the cap. Sampled-out and empty reports do not consume tokens.
Budget-exhausted drops fold into the bounded `csp.report.shed` signal (at most
one warn per refill window): no per-drop warning amplifies a flood. The bucket
stores only two numbers, not IPs or report contents, and uses no database,
network calls or background timers.

`CSP_REPORT_SAMPLE_RATE` remains an additional gate for valid and malformed
reports only. Lower it to reduce ordinary violation and malformed log volume;
`1` includes every valid report **eligible for the bucket**, not every received
report. It cannot bypass the cap. Oversize and sink-failure diagnostics do not
use the sample rate but are capped too.

This is best-effort **per-isolate log suppression**, not a request-rate or
fleet-wide cost guarantee. Isolates refill independently; eviction, restart and
new isolates start with a fresh burst. A flood can spend the shared budget and
hide legitimate CSP warnings. Absence of warnings does not prove absence of
violations. Workers invocation logs and other application log keys are not
limited by this bucket.

### Connection selection is not uniform

Do not assume setting `DATABASE_URL` overrides every binding:

| Consumer | Selection order | Source |
| --- | --- | --- |
| Normal web reads, admin, roster and sessions | Nonempty `DATABASE_URL`, then `DB.connectionString` | [`src/db/connection.ts`](../src/db/connection.ts) |
| Event write-back producer, queue/scheduled jobs | Nonempty `DATABASE_URL`, then `DB.connectionString`, then legacy `HYPERDRIVE.connectionString` | [`src/db/connection.ts`](../src/db/connection.ts), [`src/jobs/worker.ts`](../src/jobs/worker.ts) |
| `/up` DB/schema readiness and queue-depth read | Nonempty `DATABASE_URL`, then `DB.connectionString` (one client for both reads) | [`src/up-response.ts`](../src/up-response.ts) |
| Generic human-route throttle | Nonempty `DATABASE_URL`, then `DB.connectionString`; fail-open when neither source is configured or the selected store errors, with no retry against the other source | [`src/throttle.ts`](../src/throttle.ts) |
| Agent-event ingress | `AGENT_DB` when bound, otherwise nonempty `DATABASE_URL`, then `DB.connectionString` (same as public events) | [`src/agent-events/route.ts`](../src/agent-events/route.ts) |
| Homepage bot counts and profile stats (`web_v1`) | Nonempty `BOT_DATABASE_URL`, then `BOT_DB.connectionString`; no web-DB fallback (the web database holds no `web_v1` views) | [`src/db/connection.ts`](../src/db/connection.ts), [`src/counts.ts`](../src/counts.ts), [`src/profiles/routes-stores.ts`](../src/profiles/routes-stores.ts) |

Local development must keep **all** supplied bindings test-only, not just the
explicit URL. Tests must never use production/staging connections. No database
URL value or credentials should be logged when troubleshooting configuration.

### Auth and content consumers

Register both `${APP_URL}/auth/discord/callback` **and**
`${APP_URL}/join/callback` on the Discord application. Use the same application
for the public client ID, client secret and bot token.

Failure/default details are implemented in [`src/index.tsx`](../src/index.tsx),
[`src/join/route.ts`](../src/join/route.ts), [`src/invite.ts`](../src/invite.ts),
[`src/roles.ts`](../src/roles.ts), [`src/qa.ts`](../src/qa.ts),
[`src/access-log.ts`](../src/access-log.ts),
[`src/admin/guard.ts`](../src/admin/guard.ts),
[`src/csp-reports.ts`](../src/csp-reports.ts) and
[`src/agent-events/types.ts`](../src/agent-events/types.ts) (defaults) and
[`src/agent-events/ingress.ts`](../src/agent-events/ingress.ts) (admission).

## Settings outside the checked Worker contract

These names are deliberately **not** extra rows in the marked inventory:

- **Local Hyperdrive tooling:**
  `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_DB` is a Wrangler process
  variable, not a Worker `Env` property. It overrides the local Hyperdrive
  connection, not the remote binding. Miniflare requires a nonempty password,
  so our authorized passwordless test URL does not work with this override.
  Use [`wrangler.local.jsonc`](../wrangler.local.jsonc) and the explicit
  `DATABASE_URL` as shown in the README instead; do not substitute credentials.
  The local config has no Hyperdrive/remote bindings and uses local Queue names.
  Official reference:
  [Hyperdrive local development](https://developers.cloudflare.com/hyperdrive/configuration/local-development/).
- **Probe-only configuration:**
  [`spike/hyperdrive-semantics/wrangler.probe.jsonc`](../spike/hyperdrive-semantics/wrangler.probe.jsonc)
  and its separate probe `Env` have `TEST_DB_CONNECTION_STRING` and `DB`.
  The explicit string wins; missing/nonexact test URL gives 400
  `test_database_required`. This fixture accepts only the separate local
  `agent-testdb` control database, user `agent_test`, empty password. The probe
  is local-only, must not be remotely developed/deployed, and is **not** proof
  of real Hyperdrive pooling. It is not part of the main Worker configuration.
- **Live Discord ingress fixture:** `POST /internal/discord-live/v1/ingest` returns 503 unless
  `DISCORD_LIVE_INGEST_ENABLED=true` and the [ingress bindings](../src/live/ingress.ts) are valid.
  Only the installed CI fixture binds `LiveGuildHub`. Keep the flag off: recovery lacks producer epochs.
- **Injected test seams:** `SESSION_STORE`, `ROSTER_STORE`, `QUEUE_DEPTH_STORE`,
  `ADMIN_DB`, `AGENT_EVENT_SQL`, `THROTTLE_STORE`, `JOIN_DEPS`, `DISCORD_EVENTS` are in-process
  dependency/store objects, not Wrangler string vars or secrets. They are
  absent from normal deployment configuration; tests inject local fixtures.
- **Alerts (app Worker):** [`src/alerts.ts`](../src/alerts.ts) uses a fixed five-minute
  per-isolate rate window. There are no alert environment variables in the
  app Worker `Env`/`JobsEnv` contract. Do not invent settings from proposed work.
- **Tail Worker settings (separately machine-checked):** the Tail pager names
  live in the Tail Worker inventory above, not in the app table. The separate
  Tail Worker ([`tail/wrangler.jsonc`](../tail/wrangler.jsonc),
  [`tail/worker.ts`](../tail/worker.ts)) reads public var `UPTIME_URL` and
  secret `OPS_ALERT_WEBHOOK_URL` (secret name only, never a value; install
  with `wrangler secret put`, never in a file), attaches via
  `tail_consumers` services and accepts only the listed app script names.
  They are not app `Env`/`JobsEnv` keys. See
  [runbook-alerts](runbook-alerts.md) for the install procedure.
- **Sign-in date recording:** the production deploy writes `SIGN_IN_DATES` on each
  web version it uploads. It holds `recorded` or `not-recorded` and the commit. The
  next deploy reads it from Cloudflare. The Worker never does. The GitHub
  `production` Environment variable `SIGN_IN_DATES_CLEARED_DEPLOYMENT` names the one
  web deployment on which recording may start. It is unset by default. See
  [Before rolling out sign-in dates](operations/03_release.md#before-rolling-out-sign-in-dates).
- **Jobs handover:** the GitHub `production` Environment variable
  `JOBS_HANDOVER_CLEARED` holds a UTC date, a number of addresses, a last merge time
  and the date of the oldest daily pass that is not accounted for. The production
  deploy needs it only if an older or unknown Jobs version, or one with cleanup on,
  served since the last daily pass. It is unset by default. See
  [Account for every earlier daily pass](operations/03_release.md#account-for-every-earlier-daily-pass).
- **CI/tooling secrets:** deployment uses the `staging` Environment secrets
  `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`; backup automation additionally references
  `PLANETSCALE_STAGING_DATABASE_URL`. These are workflow inputs, not Worker bindings,
  have no default and must not be used as test credentials. Their procedures
  are outside this reference.

The Hono Worker serves `public/` through `assets.directory` with the named
`ASSETS` binding and `run_worker_first: true`, so static requests pass the
Worker host guard before any asset lookup. The Kit Worker serves its files
from the edge instead, with headers from `web/_headers`. Queue consumer names, cron expressions, the Hyperdrive resource
ID and route configuration are deployment metadata, not additional `Env` keys.

## Configuration checks

```sh
npm run config:check
```

[`ci/check-config-docs.mjs`](../ci/check-config-docs.mjs) uses the locked
TypeScript 7 native API to resolve `Env` and `JobsEnv` properties (including
intersections/inheritance) and checks Wrangler variables and bindings for Hono,
Kit and the jobs Worker, including named environments. It separately resolves Tail
`TailEnv` keys from
`tail/worker.ts`, Tail vars (names only) from `tail/wrangler.jsonc` top level
and named environments without assuming inheritance, Tail worker service names
and app `tail_consumers` services, and accepted app script names
(`APP_SCRIPT_NAMES`) from `tail/worker.ts` against the Tail inventory above.
It does not read `spike/hyperdrive-semantics/wrangler.probe.jsonc`; those
settings stay documented under "Settings outside the checked Worker contract"
above. Binding declarations include name-based Durable Objects,
email and rate limits; nested JSON var data is not a declaration. It rejects:

- Missing documentation for any required **or optional** property.
- A marked-table key no longer present in `Env`/`JobsEnv`.
- An actual Wrangler var/binding absent from the types or documentation.
- A Tail `TailEnv` key, Tail Wrangler var, Tail worker name, app
  `tail_consumers` service or accepted app script name absent from the Tail
  inventory, an obsolete/misspelled Tail row, or an app `tail_consumers`
  service without its Tail worker (either direction silently disables paging).
- Duplicate rows, blank metadata, malformed/absent inventory markers or invalid
  source/config input. Mentions in prose and commented-out bindings do not count.

CI checks names and row completeness. Reviewers still need to verify the
descriptions and live provider configuration against the source.
