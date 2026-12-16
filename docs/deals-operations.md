# Deals rollout and affiliate settings

The web and jobs Workers treat only `DEALS_HUB_ENABLED=true` and
`IGDB_GAMES_ENABLED=true` as enabled. The deals flag controls the hub and price
refresh. The IGDB flag controls game pages and catalog refresh. The flag order
depends on which Worker owns the crons; see [Open the public hub](#open-the-public-hub).

## Prepare the catalog

Apply the reviewed catalog and deals migrations through the normal release
process. Migration `1045` seeds the launch catalog: 27 allowlisted games and
their IGDB queue rows. The runtime role cannot insert into `games`, so add or
revoke games with a new migration. Set `DEALS_PRODUCT_MAP` on the Worker that
owns the crons to a JSON string of verified merchant product identifiers and
IGDB IDs. Use up to 12 products per store. Staging's jobs Worker carries the
launch map in `wrangler.jobs.jsonc`.

```json
{
  "steam": { "123": 456 },
  "humble-bundle": {
    "product_42_example-game": {
      "igdbId": 456,
      "productUrl": "https://www.humblebundle.com/store/example-game"
    }
  }
}
```

Launch with IGDB as the primary source for game metadata and images and Steam
as the offer source. Include only verified Steam mappings for launch. The
Humble Bundle row is seeded enabled with the Impact deep link, but Humble
offers appear only after its feed runs, which needs Impact's site verification
and the production credentials below. Keep 2Game disabled.

When adding Humble, use Impact's catalog item `Id` for the Humble key. Provision
`IMPACT_ACCOUNT_SID` and `IMPACT_AUTH_TOKEN` as jobs Worker secrets. Set
`IMPACT_HUMBLE_CATALOG_ID` and `IMPACT_HUMBLE_CAMPAIGN_ID` to the program's
verified values. The job uses the catalog item's account-specific Impact link
when its host, campaign and product SKU pass validation.

The parked 2Game adapter accepts the `2game` product map in the same shape as
Humble. If the program is brought online, set `TWO_GAME_FEED_URL` to its approved
HTTPS merchant export. The adapter expects a JSON array of entries with
`id`, `currency`, `productUrl`, `inStock` and `priceCents`. Entries may include
`regularPriceCents` and an ISO `expiresAt`. Check this contract against the
merchant export before enabling the program.

For IndieGala, map each verified Game Data API product ID to the catalog's
IGDB ID and the canonical `/store/game/` product URL, in the same shape as
the Humble map. The Jobs Worker reads the first page of US IndieGala discounts
from the Game Data API with its `GDA_API_URL` and `GDA_API_KEY` bindings.
Only a current USD discount whose product ID and canonical URL match the map
is eligible. The published `GET /v1/deals` contract defines the filters and
the `items` response. Set the approved referral with `link_method=param` and
`param_name=ref` through the moderator settings and verify the sponsored link
from a published game page. [Game Data API OpenAPI contract](https://game-data-api-production.5150.workers.dev/v1/openapi.json)

## Change affiliate settings

A signed-in moderator can read `GET /admin/affiliate-programs` and submit a
same-origin JSON `PATCH /admin/affiliate-programs/<store-key>` after migration
`1052` has been applied. Pass any of `enabled`, `affiliate_tag`,
`utm_template`, `link_method`, `param_name`, `link_template` and
`product_hosts`. Use `null` to clear a tag, template or parameter name. UTM
templates accept the five standard `utm_` keys with literal values. The private
list returns up to 100 programs in store-key order after recording a moderator
access receipt without member subjects or affiliate values. Each changed setting
is written in the same transaction as its audit entry. The audit records whether
an affiliate tag or link template was present and omits its value.

Every Game Data API store has a row; only Humble Bundle and Steam start
enabled. Public offers come from the Humble Bundle, Steam, 2Game and mapped
IndieGala feeds. Other store settings prepare links for future feed adapters. To
add a store, PATCH its store key (lowercase, hyphenated, at most 32 characters)
with a `name` and `product_hosts` (lowercase ASCII DNS names). It is created disabled;
enable it with a second PATCH. Names are create-only. Product links must be
HTTPS on one of the row's hosts and lose their query string.

Pick a `link_method`:

- `none`: the product page with only the UTM values.
- `param`: `param_name` (for example `ref` or `partner`) set to the
  `affiliate_tag`.
- `network_template`: a `link_template` starting `https://<network host>/` with
  one `{url}` or `{url_encoded}` in the network's destination field and at most
  one `{sub_id}` (the tag): Impact (`*.sjv.io`, `*.pxf.io`, `*.7eer.net`; `u`),
  CJ (`url`), Awin (`/cread.php`, `ued`), Rakuten (`/deeplink`, `murl`),
  Partnerize (`prf.hn`, `/destination:`), Admitad (`ad.admitad.com`, `ulp`) or
  TradeDoubler (`/click`, `url`). Adding a network is a code change.

The PATCH builds a long sample link with the row's tag and UTM values and
refuses any configuration that would not render one. Any method other than
`none`, and every Humble offer, is sponsored: `rel="sponsored"`, the counted
`/deals?out=` redirect and the affiliate disclosure. A live offer returns a 302
to the approved destination and counts only user-activated GET navigations.
An expired offer or a paused merchant returns an uncached, noindexed 404 with
a link back to `/deals`. A Humble feed's own Impact link takes precedence over
the row's method. Humble offers without one need a tag or a template. Confirm
each program's parameters against its contract before enabling it. Example:

```json
{ "link_method": "network_template", "enabled": true,
  "link_template": "https://example.sjv.io/c/<id>/<ad>/<campaign>?u={url_encoded}&subId1={sub_id}" }
```

### Support a sponsored link report

Search production Workers Logs for the response's support reference or
`x-request-id`. On the `http.request` record for `/deals`, read
`sponsored_deal_outcome`:

| Outcome | Meaning |
| --- | --- |
| `rejected` | The redirect parameters failed validation before the offer lookup. |
| `unavailable` | The lookup found no offer eligible for a sponsored redirect. |
| `lookup_failed` | Acquiring the catalog database or looking up the offer raised an error. Read `status` and `error_class` on the same record. |
| `redirected` | A verified sponsored destination was selected. |

The field appears for `GET` navigations with `Sec-Fetch-Mode: navigate` and
`Sec-Fetch-User: ?1`. It holds only the route pattern and the fixed outcome.
Conversion counts stay on the existing `catalog_affiliate_click` event.

### Affiliate accounts

Migration `1053` seeds these rows in `store_affiliate_configs`. Only Humble
Bundle is enabled. Set another program's IDs by PATCH once its approval
arrives; its offers appear only once an offer source (a feed or the Game Data
API read) serves that store. Never add keyshops or grey-market stores.

| Store key | Program | State and IDs |
|---|---|---|
| `humble-bundle` | Impact, media partner 4850778 | Enabled, `network_template` `https://humblebundleinc.sjv.io/c/4850778/2059850/25796?u={url_encoded}`. A feed row's own Impact link still wins. |
| `gog`, `fanatical`, `gamersgate`, `voidu`, `guildwars2` | CJ, CID 8145233, PID 101949788 | Disabled. Advertisers 5877442, 5002882, 2821123, 5018082, 4120297. After approval set `https://www.anrdoezrs.net/click-101949788-<ad ID>?url={url_encoded}`. |
| `gmg`, `ubisoft`, `eshop`, `2game` | Impact, account 4850778 | Disabled; campaign IDs pending. |
| `indiegala` | Tapfiliate (3% store, 15% bundles) | Disabled by the seed. Use `param` with `ref` and the approved referral value. |

The Awin click host is allowlisted for approved programmes.

## Open the public hub

The jobs Worker owns the catalog and price crons in staging, and in production
after the [production jobs handoff](production-jobs-handoff.md). Release the
flags and product map by merging the Worker config to `main`, which deploys Jobs.
A handoff that deploys a commit with these flags enables them at the handoff,
so complete step 1 first and run the step 3 checks after the handoff.
`IGDB_GAMES_ENABLED` also starts the member game stats and Steam popularity
jobs. A failing catalog job only logs `Catalog job failed.`, so check the
Worker logs as well as the pages.

1. Provision `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET` on the cron owner
   as described in [Least-required secrets](production-jobs-handoff.md#least-required-secrets-operator-step-names-only).
   `node ci/check-jobs-secrets.mjs --env=production` must pass. Verify the
   IGDB token and query.
2. Apply every web migration to the target database. The Kit packet built with
   `__TWO_WEB_1033_COMPAT__` keeps the catalog routes and sitemap entries off
   whatever the flags say, so production needs the full journal and a packet
   built without that define.
3. Release the Jobs config with both flags and the verified Steam map by merging
   it to `main`. `deploy-production.yml` deploys Jobs last and reads back that
   cleanup is off. Never deploy Jobs by hand, because that skips the read-back. See
   [production-jobs-handoff.md](production-jobs-handoff.md#steady-state-after-the-transfer). Verify a successful scheduled refresh and a fresh
   Steam offer before enabling the Web price integration. The job runs every
   ten minutes and fetches 20 games per run, so the 27 launch games take two
   runs. They are queued ahead of the 1,000 games from migration `1051`, which
   take about 8.5 hours.
   Qualify the staging Steam map with `xfs-qualification` using `qualify_cutover=true` and
   `cutover_profile=catalog`. After the [release gate](operations/03_release.md#production-release-gate),
   promote the catalog packet as a separately authorized operator step. The
   `catalog` mode of `deploy-production` was removed and has no replacement yet.
   Record the candidate SHA, isolated proof pin, serving Auth-on version and
   manifest digest.
4. Confirm the live privacy policy covers affiliate links and that pages with
   affiliate offers place the disclosure above the fold. Verify `/deals` and a known game
   page return HTTP 200 with IGDB data, an unknown game slug returns HTTP 404,
   and the sitemap lists `/deals` and each fetched game. With more than 1,000
   fetched games, check the catalog sitemap index and its child sitemaps, not
   only the flat sitemap. Only the Kit sitemap
   lists catalog URLs, so this needs `KIT_ROUTE_SEO=true`; the Hono fallback
   omits them.

On the all-store hub, `/deals?price_max=9.99` shows locally verified USD
offers at or below $9.99. `/deals?price_max=0` shows verified free USD offers.
During production readback, open a budget URL directly and check the prices,
store links, and affiliate disclosure when a sponsored offer is present.

Release with both flags set to `false`, or roll back web to the previous version
after [the sign-in date steps](jobs-handoff.md#roll-back-past-the-sign-in-dates),
to withdraw the public routes. Pause a single store through the moderator API.
Keep CheapShark and ITAD links as provided.

Prices are US dollars and expire within 30 minutes of an observation or sooner
if the merchant reports an earlier expiry. Historical lows are TWO's own
observations for each game, store and currency. The hub, merchant views and
`/deals.md` drop any offer whose `validUntil` has passed by the end of the
read, including a local fallback served when the Game Data API is off or fails.
