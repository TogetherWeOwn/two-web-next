# Follow a store offer to its game

A visitor who follows a store offer sees that exact edition, platform, store and price on the game page.

## Sub-features

- `offer-state` tells free, priced, unavailable and expired offers apart.
- `offer-namesake` never shows one game's offer on another game with the same name.
- `offer-deal` keeps the offer when a visitor opens a game from **Game deals**.
- `offer-group` promises no open group when none is listed.

## How to get to it (user POV)

Open a shared link such as `/games/drift-vale?offer=xbox:9NDRIFTVALEB&region=us`. Or open `/deals` and choose a game.

## Driving it with Playwright

Preconditions: The [game doctor](../SKILL.md#doctor) passes.

```bash
two_web_game offers "$proof/offers" | tee "$proof/offers.log"
```

- **Offer link.** Open the five recorded Drift Vale offers. Expect **Free now**, **USD 24.00**, **Unavailable**, **No current price. The last offer has expired.**, and **USD 9.00** for the namesake.
- **Wrong game.** Open the namesake's offer on Drift Vale. Expect **This store offer is not listed for Drift Vale.**
- **Deal.** Choose **Kestrel Run** on `/deals`. Expect **Steam · US** and **USD 20.00**.

Every page must name one canonical address without the offer and say **No open group is listed**. Compare the captures in `$proof/offers` at each width.

## Gotchas

- The [examples](../../../../test/fixtures/two/examples.json) hold the expected states. Change them only with the recorded responses.
- **Checked Dec 1, 2026** comes from the recording.
