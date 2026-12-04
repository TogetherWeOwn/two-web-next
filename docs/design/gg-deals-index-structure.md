# Games index structure

The Games index helps Together We Own members and visitors find a game, check a
current official-store offer, or browse by release, price and platform. The
primary action is opening a game page. Search and filters lead to the same
shareable, server-rendered catalog results.

On December 4, 2026, `page-read` retrieved the [GG.deals home](https://gg.deals/),
[Games index](https://gg.deals/games/), and [Deals index](https://gg.deals/deals/)
through the home-line browser tier. The captured home markup started with popular
games, new deals, best deals, historical lows and wishlisted games. Featured
offers and news followed, then most wanted, new releases, upcoming games, and
gift and subscription cards. Free games had a dedicated browse link. The
Together We Own order below follows the requested deal-first sequence.

| GG.deals section or control | Together We Own version | Decision and reason |
| --- | --- | --- |
| Featured offers | Featured official-store deal | Adapted. Lead with the strongest eligible discount when the Game Data API returns a match for a published game. |
| New deals and best deals | Current discounts | Adapted. Use the existing GDA client and US Steam quotes, with prices and store names on Ember cards. The first deal appears only in the featured position. |
| Historical lows | Recent recorded lows | Adapted. A verified current quote must equal its GDA all-time low and have an exact, recent start date. |
| New releases and upcoming games | Upcoming games, then new releases | Kept. Reuse the published catalog's release presets. |
| Most popular and most wanted | Popular with members and the full catalog | Adapted. The preview uses thresholded Community ownership counts where the site publishes them. Global rank stays available in the catalog sort when enabled. |
| Free games and freebies | Free offers | Adapted. Show a zero-price official-store promotion when GDA supplies one. The existing free browse preset also covers published free-to-play listings. |
| Bundles and subscriptions | Subscription browse in the catalog filter | Skipped as a discovery section. The subscription filter has its own rollout. Bundle and subscription placements need an eligible GDA feed. |
| Filter and sort bar | Title search, collection links, existing filters and sort controls | Adapted. Reuse price range, historical low, release, platforms, genre and age controls, and price, date, popularity and critic sorts. The existing Deals hub provides store links. Discount order is used for discovery. A store or discount facet across all games needs a compatible query and data contract. |
| Cover, regular and current prices, low badge, store icons | Game cover, price, recorded-low badge and store name | Adapted. Reuse Ember typography, tokens and tags. A store name identifies a verified offer without depending on an icon. |
| Numbered results pages | Previous and next catalog pages | Adapted. Preserve canonical query parameters across server-rendered links. Filtered, sorted and later pages go directly to results. |
| News, keyshops, gift cards and extension promotions | — | Skipped. The index is for games and official-store offers. |

Use the existing Ember shell, catalog cards, filter form and attribution.
Discovery groups flow in order in the document and wrap on narrow screens.
The catalog grid keeps its existing mobile columns. Empty discovery groups are
omitted. Filtered-empty and catalog-empty states have their existing messages.
Game pages retain their per-title IGDB link, and the index retains footer
attribution. Existing account and affiliate flows are outside this change.

## Production routing readback

On December 4, 2026, the apex returned a plain Kit `404` for `GET /games`
(Ray `a64d97bb8995f5c3-AMS`) and Kit HTML `200` for
`GET /deals?view=games` (Ray `a64d97be6ca2fba2-AMS`). Shared staging
returned Kit HTML `200` for `GET /games` (Ray `a64d97c08ba31cb1-AMS`).
The active catalog packet predates the browse activation in
[#3306](https://github.com/TogetherWeOwn/two-web-next/pull/3306). The Kit
dispatcher requires `IGDB_GAMES_ENABLED` and `GAMES_INDEX_ENABLED` before it
calls the index loader. The protected catalog packet on current main already
enables both flags. The old directory permanently redirects once that index
is enabled.
