# Deals rollout and affiliate settings

The web and jobs Workers treat only `DEALS_HUB_ENABLED=true` and
`IGDB_GAMES_ENABLED=true` as enabled. The deals flag controls the hub and price
refresh. The IGDB flag controls game pages and catalog refresh. Leave both web
flags off until the jobs Worker has refreshed the launch catalog.

## Prepare the catalog

Apply the reviewed catalog and deals migrations through the normal release
process. Approve the initial game IDs in `games` independently of the feed.
Set `DEALS_PRODUCT_MAP` on the jobs Worker to a JSON object of verified merchant
product identifiers and IGDB IDs. Use up to 12 products per store.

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
`1044` has been applied. Pass any of
`enabled`, `affiliate_tag` and `utm_template`. Use `null` to clear a tag or
template. Templates accept the five standard `utm_` keys with literal values.
The list is private JSON in store-key order, limited to 20 programs. The
response is released after the moderator's access receipt is recorded. The
receipt has no member subjects or affiliate values.
Each changed setting is written in the same transaction as its audit entry.
The audit records whether an affiliate tag was present and omits its value.
Replaying the saved settings returns the existing program without a new
activity entry.

Humble's Impact links use the tag as `subId1` and pass UTM values to the verified
merchant landing page. Steam links go directly to the storefront. Before
enabling 2Game, confirm its affiliate parameters against its program contract.

## Open the public hub

1. Provision `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET` on the jobs Worker.
   Verify that the production credentials can obtain a token and query IGDB.
2. With the web flags off, enable `IGDB_GAMES_ENABLED` and `DEALS_HUB_ENABLED`
   on the jobs Worker. Verify that a scheduled refresh has populated the launch
   catalog with IGDB data and current Steam offers. The job runs every ten minutes.
3. Confirm the affiliate disclosure appears above the fold and the privacy
   policy covering affiliate links is live. Enable `IGDB_GAMES_ENABLED` and
   `DEALS_HUB_ENABLED` on the web Worker. Verify `/deals` and a known game page
   return HTTP 200 with IGDB data and an unknown game slug returns HTTP 404.

Set both web flags to `false` to withdraw the public routes. Pause a single
store through the moderator API. Keep CheapShark and ITAD links as provided.

Prices are US dollars and expire within 30 minutes of an observation or sooner
if the merchant reports an earlier expiry. Historical lows are TWO's own
observations for each game, store and currency.
