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
as the offer source. Include only verified Steam mappings for launch. Keep
Humble Bundle disabled in the affiliate settings until Impact verifies the
site and the production credentials are available. Keep 2Game disabled.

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
enabled. Public offers currently come only from the Humble Bundle, Steam and
2Game feeds, so settings for other stores prepare their links for Game Data API
offers. To add a store the API starts pricing, PATCH its store key (lowercase,
hyphenated, at most 32 characters) with a `name` and its `product_hosts`. The
row is created disabled, and a create that sets `enabled: true` is refused;
enable it with a second PATCH. Names are create-only. A product link must be
HTTPS on one of the row's hosts, and is rebuilt without its query string.

Pick a `link_method`:

- `none`: link the product page with only the UTM values.
- `param`: set `param_name` (for example `ref`, `tag` or `partner`) to the
  row's `affiliate_tag`. An enabled `param` row needs a tag.
- `network_template`: set `link_template` to the network's deep link, starting
  `https://<network host>/`, with exactly one `{url}` or `{url_encoded}` and an
  optional `{sub_id}` (the `affiliate_tag`). The host must be an Impact
  (`*.sjv.io`, `*.pxf.io`, `*.7eer.net`), CJ, Awin (`/cread.php`), Rakuten
  (`/deeplink`), Partnerize (`prf.hn`), Admitad (`ad.admitad.com`) or
  TradeDoubler (`/click`) click host. Adding a network host is a code change.
  Every supplied template is checked, even while another method is active, and
  may use `{sub_id}` at most once. The destination must be the network's
  only destination field: Impact `u`, CJ `url`, Awin `ued`, Rakuten `murl`,
  Partnerize `/destination:`, Admitad `ulp` or TradeDoubler `url`.

`product_hosts` takes lowercase DNS names, not IP addresses. An enabled store
needs at least one, and an enabled feed store needs one of its merchant hosts.
The PATCH builds a long sample link with the row's tag and UTM values and
refuses a configuration that would not fit.

Offers from a store with any method other than `none` (and all Humble offers)
are marked sponsored: they carry `rel="sponsored"`, route through the counted
`/deals?out=` redirect, and show the affiliate disclosure.

The PATCH refuses a method that would not render a link. Example:

```json
{ "link_method": "network_template", "enabled": true,
  "link_template": "https://example.sjv.io/c/<id>/<ad>/<campaign>?u={url_encoded}&subId1={sub_id}" }
```

Humble uses `param` with `partner`; its feed's Impact links use the tag as
`subId1` and pass UTM values to the verified merchant landing page. Steam links
go directly to the storefront. Before enabling a store, confirm its affiliate
parameters against its program contract.

## Open the public hub

The catalog and price jobs run on the Worker that owns the crons. On staging
that is the jobs Worker. Production crons still run on the web Worker until the
[production jobs handoff](production-jobs-handoff.md), and the Kit production
packet runs the jobs Worker's scheduled handlers. Set the flags and product map
in Worker config, never only in the dashboard.

1. Provision `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET` on the cron owner.
   Use a protected `auth-refresh` reissue for the production web Worker. Verify the IGDB token and query.
2. Apply every web migration to the target database. The Kit packet built with
   `__TWO_WEB_1033_COMPAT__` keeps the catalog routes and sitemap entries off
   whatever the flags say, so production needs the full journal and a packet
   built without that define.
3. Where a separate jobs Worker owns the crons, as on staging, enable both
   flags and the product map there first, and enable the web flags only after
   a scheduled refresh has populated the launch catalog with IGDB data and
   current Steam offers. Staging rehearses with both enabled in one deploy
   because it is not member-facing. The job runs every ten minutes and fetches
   20 games per run, so the 27 launch games take two runs. They are queued
   ahead of the 1,000 games from migration `1051`, which take about 8.5 hours. Where the web
   Worker owns the crons, as in production today, one release enables both.
   Game pages return 404 and `/deals` shows no offers until their refresh, so
   verify 30 minutes after the release.
   Qualify the staging Steam map with `xfs-qualification` using `qualify_cutover=true` and
   `cutover_profile=catalog`. After the [release gate](../CONTRIBUTING.md#production-release-gate),
   dispatch `deploy-production` in `catalog` mode with the candidate SHA,
   isolated proof pin, serving Auth-on rollback UUID and manifest digest.
4. Confirm the live privacy policy covers affiliate links and that pages with
   affiliate offers place the disclosure above the fold. Verify `/deals` and a known game
   page return HTTP 200 with IGDB data, an unknown game slug returns HTTP 404,
   and the sitemap lists `/deals` and each fetched game. With more than 1,000
   fetched games, check the catalog sitemap index and its child sitemaps, not
   only the flat sitemap. Only the Kit sitemap
   lists catalog URLs, so this needs `KIT_ROUTE_SEO=true`; the Hono fallback
   omits them.

Release with both flags set to `false`, or roll back to the previous version,
to withdraw the public routes. Pause a single store through the moderator API.
Keep CheapShark and ITAD links as provided.

Prices are US dollars and expire within 30 minutes of an observation or sooner
if the merchant reports an earlier expiry. Historical lows are TWO's own
observations for each game, store and currency.
