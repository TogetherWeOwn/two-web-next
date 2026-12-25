# Save games and price alerts

A member can save a game or one exact edition, set a price alert, and remove each of them.

## Sub-features

- `saved-game` adds a game to the wishlist and removes it.
- `saved-edition` keeps the store offer in the link.
- `saved-alert` sets a Discord price alert and turns it off.
- `saved-private` shows the lists to their owner only.

## How to get to it (user POV)

Sign in, open a game page, and choose **Manage wishlist and price alerts**. The lists are under **Your games** on `/profile`.

## Driving it with Playwright

Preconditions: The [game doctor](../SKILL.md#doctor) passes. The helper creates sessions for synthetic members.

```bash
two_web_game saved "$proof/saved" | tee "$proof/saved.log"
two_web_game alert "$proof/alert" | tee "$proof/alert.log"
```

- **Save.** Add `/games/kestrel-run`, then the Drift Vale Deluxe offer link. Expect **Kestrel Run** under the wishlist and **Drift Vale (Deluxe)**, **PC · Xbox · US** under **Saved editions**. An offer from another game must not save.
- **Return.** Open `/profile` in a second tab and follow the saved edition. Expect **Deluxe** and **USD 24.00**. Another member must see an empty wishlist.
- **Alert.** Save **20** for Kestrel Run. Expect **Discord DM when the US Steam price is $20.00 or less.** in both tabs. Turn it off in the second tab, then reload the first.
- **Remove.** Remove everything. Expect **Your wishlist is empty.**

## Gotchas

- A 503 after saving, with `MemberReadRefused` in the log, means the profile read the database outside the [member read guard](../../../../src/db/member-reads.ts).
- An alert sends nothing here. The Jobs Worker delivers alerts and does not run.
