# Search the schedule

A visitor can search upcoming events from a saved link or the search box, inspect highlighted matches across pages and browser history, and clear the query without losing the game filter.

## Sub-features

- `search-match` highlights the search term in `<mark>` elements inside upcoming event titles and excerpts.
- `search-page` keeps query highlights across pagination, Back, Forward, and reload.
- `search-clear` removes `q` and highlights while preserving `game=Chess`.
- `search-nojs` submits a new search term from the search box with JavaScript off.

## How to get to it (user POV)

- Open a saved search link such as `/events?q=needle&game=Chess`.
- Type a query in the **Search events** input on `/events` and press Enter or choose **Search**.

## Driving it with two-web.mjs

Preconditions:

- `$ctl doctor --state "$run"` returns `ok: true` with the baseline seed (21 upcoming Chess events matching `NEEDLE` and 2 matching `BLADE`).
- Start from a clean seed (`$ctl reset --state "$run"`).

- **Saved search on page 1.** Run `"$ctl" goto --state "$run" --tab search --actor guest --viewport desktop "/events?q=needle&game=Chess"` and `"$ctl" text --state "$run" --tab search --selector "mark"`. The first 20 matching cards render with `40` highlighted `NEEDLE` marks across titles and excerpts.
- **Page 2 and history.** Run `"$ctl" click --state "$run" --tab search --testid "events-pager-next"`, `"$ctl" wait --state "$run" --tab search --url "page=2"`, and `"$ctl" text --state "$run" --tab search --selector "mark"`. Expect `2` `NEEDLE` marks for the 21st card. Capture with `"$ctl" capture --state "$run" --tab search --out "$proof/search-page2-desktop"`. Run `"$ctl" back --state "$run" --tab search`, `"$ctl" forward --state "$run" --tab search`, and `"$ctl" reload --state "$run" --tab search`, then verify `"$ctl" text --state "$run" --tab search --selector "mark"` still reports `2` `NEEDLE` marks.
- **Clear search.** Run `"$ctl" click --state "$run" --tab search --testid "events-search-clear"`, `"$ctl" wait --state "$run" --tab search --selector "mark" --hidden`, and `"$ctl" state --state "$run" --tab search`. The URL keeps `game=Chess` and `page=2` with `q` removed.
- **No-JS search box at mobile width.** Run `"$ctl" goto --state "$run" --tab search-mobile --actor guest --viewport mobile --js off "/events?game=Chess"`, `"$ctl" fill --state "$run" --tab search-mobile --testid "events-search" --value "blade"`, and `"$ctl" press --state "$run" --tab search-mobile --testid "events-search" --key "Enter"`. Run `"$ctl" wait --state "$run" --tab search-mobile --url "q=blade"`, `"$ctl" text --state "$run" --tab search-mobile --selector "mark"` (expect `4` `BLADE` marks across the 2 matching cards), and `"$ctl" capture --state "$run" --tab search-mobile --out "$proof/search-blade-mobile"`.
- **Zero errors.** Run `"$ctl" errors --state "$run"`. The error list is empty.

## Gotchas

- Clearing a search keeps the current page number (`page=2`), so page 2 shows the remaining card rather than jumping back to page 1.
- In past-event previews, a match beyond the excerpt can sit inside collapsed details until expanded.
