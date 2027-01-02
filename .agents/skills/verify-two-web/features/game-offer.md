# Follow a store offer to its game

A visitor who follows a store offer sees that exact edition, platform, store, and recorded price on the game page, or a clear message when an offer belongs to a different game.

## Sub-features

- `offer-state` tells free, priced, unavailable, and expired offers apart.
- `offer-namesake` refuses to show one game's offer on another game with the same name.
- `offer-deal` keeps the offer when a visitor opens a game from **Game deals** (`/deals`).
- `offer-group` reports no open group when none is listed.

## How to get to it (user POV)

- Open a shared offer link such as `/games/drift-vale?offer=xbox:9NDRIFTVALEB&region=us`.
- Open `/deals` and choose a game card.

## Driving it with Playwright

Preconditions:

- `npm --prefix web run build` has produced `web/.svelte-kit/cloudflare/_worker.js`.
- `DATABASE_URL` points at the disposable test database and `"$skill/visit-game.mjs" --doctor` exits `0` with `PASS 1280` and `PASS 390`.

```bash
"$skill/visit-game.mjs" offers "$proof/offers" | tee "$proof/offers.log"
```

- **Offer link.** Open the five recorded Drift Vale offers. Expect **Free now**, **USD 24.00**, **Unavailable**, **No current price. The last offer has expired.**, and **USD 9.00** for the namesake.
- **Wrong game.** Open the namesake's offer on Drift Vale. Expect **This store offer is not listed for Drift Vale.**
- **Deal.** Choose **Kestrel Run** on `/deals`. Expect **Steam · US** and **USD 20.00**.

Every page must carry a canonical address without the offer query and show **No open group is listed**. Compare the captures in `$proof/offers` at each width.

## Gotchas

- [examples.json](../../../../test/fixtures/two/examples.json) holds the expected states. Change it only alongside the recorded responses.
- **Checked Dec 1, 2026** comes from the recorded Game Data API fixture.
