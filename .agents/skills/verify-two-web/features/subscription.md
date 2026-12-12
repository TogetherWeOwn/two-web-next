# Copy a calendar subscription

A visitor can copy the calendar feed or select its URL when automatic copying is unavailable.

## Sub-features

- `feed-copy` announces success after the clipboard accepts the URL.
- `feed-fallback` leaves the URL selectable without clipboard access or JavaScript.

## How to get to it (user POV)

Open **How to subscribe to the calendar** on **Events** at `/events` or the archive at `/events/past`. Both offer the full feed when no game is selected.

## Driving it with Playwright

Preconditions: Both Kit controls pass the calendar doctor. The [browser checks](../../../../ci/calendar-subscription-browser.test.ts) intercept clipboard access.

```bash
two_web_calendar calendar-subscription 'kit-.*(keyboard activation announces|reject keeps|no-JS help)' feed 8
```

- **Copy.** On each page, reach **Copy feed URL** by keyboard and press Enter. Require one write of `https://calendar.example.test/events.ics` and no success announcement until the write resolves.
- **Denied.** Press Space on **Copy feed URL** with writes refused. Require manual copy instructions and a selectable URL.
- **No JavaScript.** Open help and select the feed URL at both widths. Check all four cases per page in `feed.log`.

## Gotchas

- The feed URL must omit the search and page parameters. Selecting a game can change the feed.
- The [fixture](../../../../test/helpers/calendar-subscription-fixture.ts) requires no events. Do not open a calendar client or import the feed.
