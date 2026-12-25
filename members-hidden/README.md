# Members page at 66c6efed5

Built Worker, two throwaway Postgres databases (one for the website, one standing in for the bot). Every person is made up.

## Before and after

| | d252ec54e, tests without the fix | 66c6efed5, with the fix |
| --- | --- | --- |
| Person on the bot's hidden list | named on `/members` | on no page, in no search, not in the access log |
| Bot's hidden list unknown (4 cases) | page lists members | 503, no member read |

At d252ec54e the page test fails with `expected '<!doctype html>…' not to contain 'Avery hides'`. The four unknown-list cases fail too, because the page answers with a list. All five pass from 528d3105d.

## Walk of the built site, [walk.mjs](walk.mjs)

```
PASS staff have not confirmed: 503, no names, nothing logged
PASS nobody hidden in Discord yet: Ada and Cleo are listed, Bram (hidden on the website) is not
PASS hidden in Discord: Ada and Cleo are on no page, in no search, and not among 51 logged reads
PASS guest goes to sign-in, non-member gets 403, /members/ stays 404
PASS 1440px: no sideways scroll, no failed requests, no accessibility faults, paging and search work
PASS 390px: no sideways scroll, no failed requests, no accessibility faults, paging and search work
```

Ada and Cleo are hidden in Discord, Bram on the website. None of them is in the pictures.

| 1440 px | 390 px |
| --- | --- |
| ![Members at 1440 px](members-1440.png) | ![Members at 390 px](members-390.png) |
