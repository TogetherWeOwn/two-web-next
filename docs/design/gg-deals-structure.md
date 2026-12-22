# Game detail structure

Reference captured on 2026-12-04 with `page-read` through the Camoufox home tier. The HTML preserves sections the Markdown extraction omits. [Cyberpunk 2077 on gg.deals](https://gg.deals/game/cyberpunk-2077/)

| gg.deals section, in page order | Ember game detail | Decision and reason |
| --- | --- | --- |
| Hero with cover, title, edition links, collection and alert actions, current price and historical-low tabs | Existing Ember cover and title, followed by offers. Wishlist and alert management links follow price history when enabled. | Adapted. Keep the primary price comparison close to the title and use the existing profile workflow. |
| Official store comparison, then keyshop comparison | Official storefront offers in a store and price table, with existing affiliate disclosure and checkout links. | Adapted. The comparison uses verified merchants. Keyshops, coupon codes and marketplace fees are skipped. |
| Editions, DLCs and packs | Existing add-ons and editions section after media. | Kept. Group the catalog's base game, DLC, expansions, bundles and editions together when present. |
| About section with a media gallery and a Game Info sidebar | Game details beside About and Media on desktop, with one column on mobile. Show platforms, genres, developer, publisher, release and age ratings where present. Existing Global and Steam store details retain their source labels. | Adapted. Put the facts first in the stacked reading order. Media continues to use the available IGDB images and trailer links. |
| Related Articles | No equivalent on the game page. | Skipped. The game page has no editorial feed. |
| Detailed price history chart, historical lows by price and time, and another alert action | Official price history directly after the comparison, using the existing lows and chart when the payload supplies them. | Adapted. Use the existing Game Data API integration for new provider data. Hide the chart and lows independently when they have no observations. |
| User reviews and live streams | Existing TWO member reviews, after related games. | Adapted. Preserve the existing review workflow. Skip the live stream feed. |
| Similar Games | Existing catalog links and separately attributed IGDB suggestions after add-ons and editions. | Kept. Reuse the current related-game results. |
| Top 50 games, purchase guide and FAQ | No equivalent on the game page. | Skipped. These blocks serve a broader directory or key-buying workflow. |

## Design contract

- A visitor should be able to identify the game, compare official prices and reach the correct storefront. The cover and title lead, then offers, price history and enabled profile actions. Game facts, description, media, add-ons, related games and reviews follow.
- The references are the [captured game page](https://gg.deals/game/cyberpunk-2077/) for section placement and the [existing Ember game detail](https://github.com/TogetherWeOwn/two-web-next/blob/f5b3e6b5ba08f198aa407f188fb3e36225c27b36/docs/evidence/game-details/README.md) for visual treatment. Keep Ember typography, panel borders, raised surfaces and muted text tokens.
- At desktop widths the narrow game details column sits beside the wider content column. At mobile widths both columns stack in reading order. The offer table keeps store and price headers at both sizes.
- Cover the populated and sparse states. Empty data sections disappear. Existing member review controls remain available to eligible members. Keep the per-game **View on IGDB.com** link when supplied and the footer credit.
- Existing TWO-owned data and account workflows stay in place. Route new catalog provider data through the Game Data API client and keep the databases separate. The index, Markdown representation, social previews, breadcrumbs and related-game query belong to their own changes.
