# Show and hide past events

A visitor can open the past-events preview on the schedule without losing the active game filter or page number, hide it again, and restore either state through browser history.

## Sub-features

- `past-show` reveals archived Chess events while keeping `game=Chess` and `page=2`.
- `past-hide` removes the past-events preview and `past=1` while preserving the upcoming card on page 2.
- `past-history` restores the open and closed states on Back and Forward.

## How to get to it (user POV)

- Open `/events?game=Chess&page=2` and choose **Show past events**.
- Open an expanded link directly at `/events?game=Chess&past=1&page=2` and choose **Hide past events**.
- Navigate with browser Back and Forward after toggling the preview.

## Driving it with two-web.mjs

Preconditions:

- `$ctl doctor --state "$run"` returns `ok: true` with a migrated, seeded disposable database (21 upcoming and 2 past Chess events).
- Start from a clean seed (`$ctl reset --state "$run"`).

- **Open closed list.** Run `"$ctl" goto --state "$run" --tab past --actor guest --viewport desktop "/events?game=Chess&page=2"` and `"$ctl" wait --state "$run" --tab past --role link --name "Show past events"`. Capture the closed baseline with `"$ctl" capture --state "$run" --tab past --full-page --out "$proof/past-closed-desktop"`. The page renders with `x-two-renderer: kit`, `status: 200`, and no past Chess cards visible.
- **Show past events.** Run `"$ctl" click --state "$run" --tab past --role link --name "Show past events"`, then `"$ctl" wait --state "$run" --tab past --text "Past Chess gathering 1"`. Run `"$ctl" state --state "$run" --tab past`. The URL includes `game=Chess`, `past=1`, and `page=2`. Capture proof with `"$ctl" capture --state "$run" --tab past --full-page --out "$proof/past-open-desktop"`.
- **Hide past events.** Run `"$ctl" click --state "$run" --tab past --role link --name "Hide past events"` and `"$ctl" wait --state "$run" --tab past --text "Past Chess gathering 1" --hidden`. Run `"$ctl" state --state "$run" --tab past` and `"$ctl" capture --state "$run" --tab past --full-page --out "$proof/past-hidden-desktop"`. `past=1` disappears while `game=Chess` and `page=2` stay.
- **History round-trip.** Run `"$ctl" back --state "$run" --tab past`, `"$ctl" wait --state "$run" --tab past --text "Past Chess gathering 1"`, and `"$ctl" capture --state "$run" --tab past --full-page --out "$proof/past-back-desktop"`. Then run `"$ctl" forward --state "$run" --tab past`, `"$ctl" wait --state "$run" --tab past --text "Past Chess gathering 1" --hidden`, and `"$ctl" capture --state "$run" --tab past --full-page --out "$proof/past-forward-desktop"`.
- **Mobile width (closed, expanded direct link, and hide).** Run `"$ctl" goto --state "$run" --tab past-mobile --actor guest --viewport mobile "/events?game=Chess&page=2"`, `"$ctl" wait --state "$run" --tab past-mobile --role link --name "Show past events"`, and `"$ctl" capture --state "$run" --tab past-mobile --full-page --out "$proof/past-closed-mobile"`. Then open `"$ctl" goto --state "$run" --tab past-mobile --actor guest --viewport mobile "/events?game=Chess&past=1&page=2"`, `"$ctl" wait --state "$run" --tab past-mobile --text "Past Chess gathering 1"`, and `"$ctl" capture --state "$run" --tab past-mobile --full-page --out "$proof/past-open-mobile"`. Click `"Hide past events"`, wait for `"Past Chess gathering 1"` to be hidden, and capture `"$ctl" capture --state "$run" --tab past-mobile --full-page --out "$proof/past-hidden-mobile"`.
- **Zero errors.** Run `"$ctl" errors --state "$run"`. The error list is empty.

## Gotchas

- A text search query (`q=...`) can open past results automatically. Leave `q` unset when testing the manual toggle.
- Repeat both the open and hidden checks after Back and Forward so a stale URL without a DOM swap cannot pass.
