# Save games and price alerts

A member can save a game or a specific store edition, configure and disable a Discord price alert, and verify that saved lists remain private to their owner.

## Sub-features

- `saved-game` adds a game to the wishlist and removes it.
- `saved-edition` preserves the store offer in the saved edition link.
- `saved-alert` sets a Discord price alert threshold and turns it off.
- `saved-private` shows saved lists only to their owner.

## How to get to it (user POV)

- Sign in, open a game page such as `/games/kestrel-run`, and choose **Manage wishlist and price alerts**.
- Open `/profile` directly and manage **Your games**.

## Driving it with Playwright

Preconditions:

- `npm --prefix web run build` has produced `web/.svelte-kit/cloudflare/_worker.js`.
- `DATABASE_URL` points at the disposable test database and `"$skill/visit-game.mjs" --doctor` exits `0` with `PASS 1280` and `PASS 390`.

```bash
"$skill/visit-game.mjs" saved "$proof/saved" | tee "$proof/saved.log"
"$skill/visit-game.mjs" alert "$proof/alert" | tee "$proof/alert.log"
```

- **Save.** Add `/games/kestrel-run`, then the Drift Vale Deluxe offer link. Expect **Kestrel Run** under the wishlist and **Drift Vale (Deluxe)**, **PC · Xbox · US** under **Saved editions**. Adding a namesake offer from another game must fail with **That change could not be saved.**
- **Return and privacy.** Open `/profile` in a second tab and follow the saved edition. Expect **Deluxe** and **USD 24.00**. Sign in as another member and expect an empty wishlist.
- **Alert.** Save **20** for Kestrel Run. Expect **Discord DM when the US Steam price is $20.00 or less.** in both tabs. Turn it off in the second tab, reload the first, and expect **No Discord price alert.**
- **Remove.** Remove every saved item and expect **Your wishlist is empty.**

## Gotchas

- A `503` after saving with `MemberReadRefused` in the log means the profile read the database outside the [member read guard](../../../../src/db/member-reads.ts).
- Price alerts do not send Discord DMs here because the Jobs Worker does not run in offline mode.
