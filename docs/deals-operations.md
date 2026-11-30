# Deals rollout and affiliate settings

The web and jobs Workers treat only `DEALS_HUB_ENABLED=true` as enabled. Unset
or `false` keeps public deals and scheduled refresh off. Humble Bundle and Steam
are enabled in the database for the initial catalog. 2Game starts disabled.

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

Use Impact's catalog item `Id` for the Humble key. Provision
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
`1043` has been applied. Pass any of
`enabled`, `affiliate_tag` and `utm_template`. Use `null` to clear a tag or
template. Templates accept the five standard `utm_` keys with literal values.
Each changed setting is written in the same transaction as its audit entry.
The audit records whether an affiliate tag was present and omits its value.

Humble's Impact links use the tag as `subId1` and pass UTM values to the verified
merchant landing page. Steam links go directly to the storefront. Before
enabling 2Game, confirm its affiliate parameters against its program contract.

## Open the public hub

With credentials and catalog mappings provisioned, prepare fresh prices by
enabling the jobs flag while the web flag stays off. Verify a successful
refresh, which runs every ten minutes. Flip the web flag once written IGDB
commercial approval, Impact/Humble verification, the affiliate disclosure and
a live privacy policy covering affiliate links are in place. Set the flag to
`false` to withdraw the hub.
Pause a single store through the moderator API.

Prices are US dollars and expire within 30 minutes of an observation or sooner
if the merchant reports an earlier expiry. Historical lows are TWO's own
observations for each game, store and currency.
