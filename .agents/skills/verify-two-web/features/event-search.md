# Search the schedule

A visitor can see why events matched a query, open a full description, and clear the search without losing the game filter.

## Sub-features

- `search-match` highlights matches in titles and descriptions.
- `search-page` preserves matches across history and reload.
- `search-clear` removes highlights and keeps the selected game.

## How to get to it (user POV)

Open `/events?q=needle&game=Chess` from a saved link or submit a new query in the event search box.

## Driving it with Playwright

Preconditions: The calendar doctor passes. The [search fixture](../../../../ci/schedule-search-context-browser.test.ts) provides 21 Chess events with both search terms.

```bash
two_web_calendar schedule-search-context 'Kit schedule .*(keyboard paging|native search)' search 3
```

- **Saved search.** Expect 20 results with **NEEDLE** highlighted. Press Enter on the first description summary and on `events-pager-next`. The last match remains highlighted after Back, Forward, and reload.
- **Clear.** Click `events-search-clear`. The highlights and `q` disappear. The URL still contains `game=Chess`.
- **Search box.** With JavaScript off, enter `blade` in `events-search` and press Enter. Expect **BLADE** in both title and excerpt. Require both widths for paging and the phone case for native search in `search.log`.

## Gotchas

- Clear keeps the current page. Expect one remaining card on page two.
- The synthetic database does not record search analytics. The browser check covers results and navigation only.
