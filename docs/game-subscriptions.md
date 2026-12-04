# Games subscription filters

On `/games`, select one or more subscriptions and choose **Apply filters** to see games in any selected service. The other filters narrow these results. The Platforms filter uses the game's IGDB platforms. Check your storefront for the platforms and plans covered by a particular membership.

| Filter | U.S. memberships |
| --- | --- |
| Game Pass Ultimate | Xbox One and Xbox Series Ultimate, plus PC Game Pass |
| PlayStation Plus | Extra and Premium on PS4 and PS5 |
| EA Play | Base EA Play on the EA app |
| Ubisoft+ | Premium and Classics on the PC storefront |

The Kit route uses the [Game Data API subscription endpoints](https://github.com/TogetherWeOwn/game-data-api/blob/main/docs/subscriptions.md) under the existing `GAMES_FILTERS_ENABLED` and `GDA_ENABLED` flags. The game browser reads only selected services. It follows up to 32 pages per service with one four-second deadline per service and joins the deduplicated IDs to IGDB's local allowlisted catalog before sorting and pagination. If a selected service fails, the page keeps the selections and reports that availability is temporarily unavailable. Empty results from successful reads get the standard no-matches message.
