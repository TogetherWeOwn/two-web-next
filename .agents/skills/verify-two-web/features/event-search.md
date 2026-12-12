# Search the schedule

A visitor can check matches in upcoming events, open a full description, and clear the search without losing the game filter.

## Sub-features

- `search-match` checks for highlights in the first upcoming card's title and excerpt.
- `search-page` checks the excerpt highlight after Back, Forward, and reload.
- `search-clear` removes highlights from the card on page two and keeps the selected game.

## How to get to it (user POV)

Open `/events?q=needle&game=Chess` from a saved link or submit a new query in the event search box.

## Driving it with Playwright

Preconditions: The calendar doctor passes. The [search fixture](../../../../ci/schedule-search-context-browser.test.ts) provides 21 upcoming Chess events with both search terms and no past events.

```bash
two_web_calendar schedule-search-context 'Kit schedule .*(keyboard paging|native search)' search 3
```

- **Saved search.** Expect 20 cards. Check that the first card highlights **NEEDLE** in its title and excerpt. Press Enter on **Full description**, then on `events-pager-next`. Check both highlights on the single card on page two.
- **History.** Go Back, then Forward, then reload. After each step, check for **NEEDLE** highlighted in the first card's excerpt.
- **Clear.** Click `events-search-clear`. The highlights and `q` disappear. The URL still contains `game=Chess`.
- **Search box.** With JavaScript off, enter `blade` in `events-search` and press Enter. Expect **BLADE** highlighted in the first card's title and excerpt. Require both widths for paging and the phone case for native search in `search.log`.

## Gotchas

- In past event previews, a match beyond the excerpt can stay hidden in collapsed details. Open **Full description** to see it without highlighting. This applies whether the past event appears alongside upcoming events or on its own.
- Clear keeps the current page. Expect one remaining card on page two.
- The synthetic database does not record search analytics. The browser check covers results and navigation only.
