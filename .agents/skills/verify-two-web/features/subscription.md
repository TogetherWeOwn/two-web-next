# Copy a calendar subscription

A visitor can copy the calendar feed URL from `/events` or `/events/past`, fall back to manual selection when clipboard access or JavaScript is unavailable, and fetch a real iCalendar feed from `/events.ics`.

## Sub-features

- `feed-copy` copies the query-free `/events.ics` URL to the clipboard and announces success.
- `feed-denied` shows manual copy guidance when clipboard writes are denied.
- `feed-nojs` keeps the feed URL readable and selectable with JavaScript off.
- `feed-ics` serves `text/calendar` with `BEGIN:VCALENDAR` and seeded upcoming events from `/events.ics`.

## How to get to it (user POV)

- Open **How to subscribe to the calendar** on `/events` (even while a search query is active).
- Open **How to subscribe to the calendar** on `/events/past`.
- Request `/events.ics` directly from the feed link.

## Driving it with two-web.mjs

Preconditions:

- `$ctl doctor --state "$run"` returns `ok: true` with the baseline seed.
- Start from a clean seed (`$ctl reset --state "$run"`).

- **Copy from `/events` with an active search query.** Run `"$ctl" goto --state "$run" --tab sub --actor guest --viewport desktop --clipboard allow "/events?q=needle"`, `"$ctl" click --state "$run" --tab sub --text "How to subscribe to the calendar"`, and `"$ctl" text --state "$run" --tab sub --testid "subscription-feed-url"`. Confirm the URL ends in `/events.ics` with no `q=` parameter. Run `"$ctl" click --state "$run" --tab sub --role button --name "Copy feed URL"`, `"$ctl" wait --state "$run" --tab sub --text "Calendar feed URL copied."`, and `"$ctl" clipboard --state "$run" --tab sub`. Confirm the clipboard text matches the feed URL. Capture with `"$ctl" capture --state "$run" --tab sub --out "$proof/sub-copied-desktop"`.
- **Verify real `/events.ics` response.** Run `"$ctl" fetch --state "$run" "/events.ics"`. Confirm `status: 200`, `contentType` starting with `text/calendar`, and body containing `BEGIN:VCALENDAR`, `SUMMARY:Friday night games`, and `END:VCALENDAR`.
- **Clipboard denied on `/events/past` at mobile width.** Run `"$ctl" goto --state "$run" --tab sub-deny --actor guest --viewport mobile --clipboard deny "/events/past"`, `"$ctl" click --state "$run" --tab sub-deny --text "How to subscribe to the calendar"`, and `"$ctl" click --state "$run" --tab sub-deny --role button --name "Copy feed URL"`. Run `"$ctl" text --state "$run" --tab sub-deny --testid "subscription-copy-status"` and confirm it reads `Select the feed URL and copy it manually in your calendar app.` Capture with `"$ctl" capture --state "$run" --tab sub-deny --out "$proof/sub-denied-mobile"`.
- **No-JS fallback.** Run `"$ctl" goto --state "$run" --tab sub-nojs --actor guest --viewport mobile --js off "/events"`, `"$ctl" click --state "$run" --tab sub-nojs --text "How to subscribe to the calendar"`, and `"$ctl" text --state "$run" --tab sub-nojs --testid "subscription-feed-url"`. Confirm the readonly input still holds the full `/events.ics` URL.
- **Zero errors.** Run `"$ctl" errors --state "$run"`. The error list is empty.

## Gotchas

- Selecting a game filter (`?game=Chess`) narrows the feed URL to that game, while text search (`?q=...`) and `page=` must never appear in the feed URL.
- `/islands/copy-link.js` clears its toast status after 4 seconds, so verify or capture immediately after clicking **Copy feed URL**.
