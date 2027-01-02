# Choose and share a game

A visitor can find a game for a group, try another suggestion, and send the group a link to the same pick with JavaScript off.

## Sub-features

- `picker-empty` explains when no game fits.
- `picker-next` offers another game for the same group.
- `picker-share` restores the selection from its URL in a second tab.

## How to get to it (user POV)

- Open `/tools/game-picker` directly.
- Open `/faq`, choose **Crossplay checker**, then **Open the Game Picker**.
- Open a shared result URL from another player.

## Driving it with Playwright

Preconditions:

- `npm --prefix web run build` has produced `web/.svelte-kit/cloudflare/_worker.js`.
- The standalone doctor passes: `"$skill/pick-game.mjs" --doctor` exits `0` with `PASS 1280` and `PASS 390`.
- The built catalog has at least two three-player crossplay games.

Run the helper once for all three entry points at both `1280x800` and `390x844`:

```bash
"$skill/pick-game.mjs" "$proof/picker" | tee "$proof/picker.log"
```

- **Direct.** Select **8 players** under **Group size** and click **Pick a game**. Expect **No matching game**.
- **Checker.** Follow **Crossplay checker** from `/faq`, then **Open the Game Picker**. Select **3 players** and press Enter on **Pick a game**. Expect **Fortnite**. Choose **Pick another game**. Expect **Helldivers 2**.
- **Shared link.** Open the resulting URL in another tab. Expect **Helldivers 2**, **Crossplay**, and **3 players**, and zero cookies. Compare the three captures in `$proof/picker` at each width.

## Gotchas

- Share the URL after the redirect. It includes `game=helldivers-2` after the second pick.
- This trip runs native forms with JavaScript off. Keep the link local; no Discord message is part of the proof.
