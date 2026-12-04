# Games subscription catalogs

The `/games` subscription filter uses a dated U.S. snapshot of official catalogs. Selecting several subscriptions returns games in any selected service. Other filters still narrow those results. The snapshot stores matching Together We Own catalog slugs. The normal allowlist and IGDB hydration rules still govern which cards can appear.

The Game Data API customer contract does not publish subscription availability. The refresh reads these official public catalogs instead.

| Filter | U.S. coverage | Source |
| --- | --- | --- |
| Game Pass | Console and PC plans in the Ultimate listing, including its EA Play benefit | [Xbox Game Pass library](https://www.xbox.com/en-US/xbox-game-pass/games) and its Xbox Browse JSON |
| PlayStation Plus | Game Catalog, Classics, monthly games and the Ubisoft+ Classics collection offered through Plus | [PlayStation Plus game finder](https://www.playstation.com/en-us/ps-plus/games/#game-finder) and its catalog JSON |
| EA Play | Base EA Play on the EA app | [EA Play games](https://www.ea.com/ea-play/games/ea-play) and its Drop API catalog |
| Ubisoft+ | Premium and Classics on the U.S. storefront | [Ubisoft+ games](https://store.ubisoft.com/us/ubisoftplus/games?lang=en_US) and its storefront search index |

From an installed checkout, run `node --import tsx bin/refresh-game-subscriptions.ts` to refresh `src/games/subscription-catalog.json`. Review additions and removals against the publisher catalogs, then include the regenerated file in the catalog release. The page shows the snapshot date. Refresh before shipping the filter and when updating catalog membership after a rotation.

The command bounds responses and checks pagination before replacing the snapshot. It maps titles to seeded catalog slugs using punctuation-insensitive exact matching and a small set of explicit title aliases. Same-name releases without a distinguishing title and unmatched products stay out until their mapping can be verified. The Worker serves the checked snapshot with no request-time provider calls.
