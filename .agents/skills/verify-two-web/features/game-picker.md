# Choose and share a game

A visitor can find a game for a group, try another suggestion, and send the group a link to the same pick.

## Sub-features

- `picker-empty` explains when no game fits.
- `picker-next` offers another game for the same group.
- `picker-share` restores the selection from its URL.

## How to get to it (user POV)

Open `/tools/game-picker` directly. Or open `/faq`, choose **Crossplay checker**, then **Open the Game Picker**. A recipient can open a shared result link.

## Driving it with Playwright

Preconditions: The [Game Picker doctor](../SKILL.md#doctor) passes. The built catalog has at least two three-player crossplay games.

Run `two_web_local "$skill/pick-game.mjs" "$proof/picker" | tee "$proof/picker.log"` once for all entries.

- **Direct.** Select **8 players** under **Group size**. Click **Pick a game**. Expect **No matching game**.
- **Checker.** Follow both links from the FAQ. Select **3 players** and press Enter on **Pick a game**. Expect **Fortnite**. Choose **Pick another game**. Expect **Helldivers 2**.
- **Shared link.** Open the resulting URL in another tab. Expect **Helldivers 2**, **Crossplay**, and **3 players**. Compare the three states in `$proof/picker` at each width.

## Gotchas

- Share the URL after the redirect. It includes `game=helldivers-2` after the second pick.
- This trip uses native forms with JavaScript off. Keep the link local. No Discord message is part of the proof.
