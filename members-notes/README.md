# Members page, the four review notes

Built Worker, two throwaway Postgres databases, made-up members. Before is 0257e4df7, after is 32afa4f1e. Script: [walk.mjs](walk.mjs).

| | Before | After |
| --- | --- | --- |
| Search `𝓕𝓪𝓷𝓬𝔂`, `fancy`, `Kael™` | 0 found each | 1 found each |
| Search `kael`, `player 03` | 1 found each | 1 found each |
| First page, other people shown and logged | 22 shown, 23 logged | 22 shown, 22 logged |
| Second page | 11 shown, 11 logged | 11 shown, 11 logged |
| Sideways scroll, 32 wide letters, Admin and Game deals shown | 48 px at 981, 40 at 990, 31 at 1000, 22 at 1010, 9 at 1024, 2 at 1032 | none at 14 widths from 320 to 1440 px |
| Name pill at 981, 1024 and 1280 px | 224, 224, 224 px | 132, 170, 224 px |

Two more people have stylized names and are hidden, one on the website and one in Discord. No search finds them.

`/%6dembers` gives the same answer as `/members` before and after: 302 to sign-in for a guest, 403 for a non-member, and the same list with one access log row per read for a member. `/%6dembers/` and `/members/` are 404s.

| 981 px before | 981 px after |
| --- | --- |
| ![Header at 981 px before](header-981-before.png) | ![Header at 981 px after](header-981-after.png) |
