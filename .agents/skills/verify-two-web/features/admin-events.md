# Manage events as a moderator

Moderators can create a draft event, publish it to the public schedule, pause and reopen RSVPs, and cancel the event with every transition reflected on public pages and in `activity_log`, while non-moderators are refused with 403.

## Sub-features

- `admin-refuse-member` answers `403` when a regular member requests `/admin/events`.
- `admin-create-publish` creates a draft on `/admin/events/new` and publishes it so guests find it on `/events`.
- `admin-rsvp-pause` pauses and reopens RSVPs from `/admin/events` and updates the member's `/e/[key]` view.
- `admin-cancel` cancels the published event so `/e/[key]` answers `410` with the cancelled notice and records every transition in `activity_log`.

## How to get to it (user POV)

- Sign in as a moderator and open `/admin/events`.
- Choose **New event** (`/admin/events/new`), create a draft, then use **Publish**, **Pause RSVPs**, **Reopen RSVPs**, and **Cancel** on `/admin/events`.

## Driving it with two-web.mjs

Preconditions:

- `$ctl doctor --state "$run"` returns `ok: true` with the baseline seed.
- Start from a clean seed (`$ctl reset --state "$run"`).

- **Non-moderator refusal.** Run `"$ctl" fetch --state "$run" --actor member --no-redirect "/admin/events"`. Confirm `status: 403`.
- **Create draft.** Run `"$ctl" goto --state "$run" --tab admin --actor moderator --viewport desktop "/admin/events/new"`. Fill:
  - `--label "Title" --value "Empirical Raid Night"`
  - `--label "Game" --value "Helldivers 2"`
  - `--label "Description" --value "Moderator-created raid night."`
  - `--label "Starts (local wall time, YYYY-MM-DD HH:mm)" --value "2099-06-15 19:00"`
  - `--label "Ends (local wall time, YYYY-MM-DD HH:mm)" --value "2099-06-15 21:00"`
  - `--label "Location" --value "Voice Lobby 2"`
  - `--label "Capacity (empty = unlimited)" --value "8"`
  Click `--testid "save-event"` and wait for `--url "/admin/events/"`.
- **Publish and verify publicly.** Open `"/admin/events"` on `admin`, wait for `--role link --name "Empirical Raid Night" --exact`, and click `--role button --name "Publish Empirical Raid Night" --exact`. In a guest tab `pub`, open `"/events?q=Empirical"`, click `--role link --name "Empirical Raid Night"`, and read the resulting `/e/<key>` pathname from `"$ctl" state --state "$run" --tab pub`. Capture `"$ctl" capture --state "$run" --tab pub --out "$proof/admin-published-desktop"`.
- **Pause and reopen RSVPs.** On `admin` at `"/admin/events"`, click `--selector 'summary[aria-label*="Empirical Raid Night"]'` and then `--role button --name "Pause RSVPs for Empirical Raid Night" --exact`. Open the event path as `--actor member --viewport mobile` in tab `rsvp-check`, wait for `--testid "rsvp-paused"`, and capture `"$ctl" capture --state "$run" --tab rsvp-check --out "$proof/admin-paused-mobile"`. Return to `"/admin/events"` on `admin`, click `--role button --name "Reopen RSVPs for Empirical Raid Night" --exact`, reload `rsvp-check`, and wait for `--testid "rsvp-going"`.
- **Cancel and verify audit log.** On `admin` at `"/admin/events"`, click `--role button --name "Cancel Empirical Raid Night" --exact`. Reload `pub` and wait for `--testid "event-cancelled"` (HTTP `410`). Capture `"$ctl" capture --state "$run" --tab pub --out "$proof/admin-cancelled-desktop"`. Run `"$ctl" db --state "$run" activity-log` and confirm five rows for `Empirical Raid Night`: created, published, paused RSVPs, reopened RSVPs, and cancelled.
- **Zero errors.** Run `"$ctl" errors --state "$run"`. The error list is empty.

## Gotchas

- `Location` is optional for saving a draft but required to publish. Omitting `Location` returns HTTP `422` on publish and re-renders the editor.
- On `/admin/events`, both the title link and the **Review** link include the event title in their accessible names. Pass `--exact` when locating the title link.
- A cancelled event intentionally returns HTTP `410` on `/e/[key]`; `two-web.mjs` records `>= 500` as errors and reports `410` cleanly in `state`.
