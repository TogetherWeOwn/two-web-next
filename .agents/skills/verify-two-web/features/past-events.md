# Show and hide past events

A visitor can inspect earlier events and return to the same page of upcoming events.

## Sub-features

- `past-show` opens the preview without losing the game filter.
- `past-hide` closes the preview and preserves the page.
- `past-history` restores either state through browser history.

## How to get to it (user POV)

Open `/events?game=Chess&page=2` and choose **Show past events**. An expanded link at `/events?game=Chess&past=1&page=2` opens the preview directly.

## Driving it with Playwright

Preconditions: The calendar doctor passes. The [navigation fixture](../../../../test/helpers/calendar-navigation-acceptance.ts) supplies upcoming and past Chess events.

```bash
two_web_calendar calendar-navigation 'Kit: shipped .*(closed preview|keyboard Hide commits)' past 4
```

- **Show.** Click **Show past events**. Expect **Past navigation gathering 0** alongside the second page of Chess events.
- **Hide.** Open the expanded link. Press Enter on **Hide past events**. The preview and `past=1` disappear. The 20 upcoming cards remain.
- **History.** Go Back and Forward. The preview reopens and closes in the same document. Require both cases at both widths in `past.log`. Compare `manual-open` and `manual-closed` under `navigation/`.

## Gotchas

- A text search can force the preview open. Start without `q` for the manual toggle.
- The [browser checks](../../../../ci/calendar-navigation-browser.test.ts) capture the closed control before the click. Use the assertions and the expanded view to confirm the result.
