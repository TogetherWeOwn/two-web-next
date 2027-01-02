# RSVP and join a waitlist

A visitor sees the sign-in prompt on an event page without seeing member-only details, while a signed-in member can RSVP going, withdraw, or join and leave the waitlist on a full event with changes persisted in Postgres.

## Sub-features

- `rsvp-guest` shows **Log in with Discord** on `/e/[key]` without leaking member bio or roster details.
- `rsvp-going` confirms the member's seat, updates the going count, and persists across a second tab and Postgres `rsvps`.
- `rsvp-withdraw` removes the member's RSVP and restores the open seat.
- `rsvp-waitlist` queues a member on a full-capacity event (`#1 in line`) and lets them leave the waitlist.

## How to get to it (user POV)

- Open `/events` and choose an event title, or visit `/e/<event_key>` directly.
- As a member, choose **I'm in** (or **Join the waitlist** when full), then **Can't make it** (or **Leave the waitlist**).

## Driving it with two-web.mjs

Preconditions:

- `$ctl doctor --state "$run"` returns `ok: true` with the baseline seed: open event `01J00000000000000000000015` (capacity 10, 1 going) and full event `01J00000000000000000000020` (capacity 1, 1 going).
- Start from a clean seed (`$ctl reset --state "$run"`).

- **Guest view.** Run `"$ctl" goto --state "$run" --tab guest --actor guest --viewport desktop "/e/01J00000000000000000000015"` and `"$ctl" wait --state "$run" --tab guest --role link --name "Log in with Discord"`. Confirm the page does not expose `Bio that must never reach a guest 7f3a` (`"$ctl" text --state "$run" --tab guest --text "Bio that must never reach a guest 7f3a"` returns `count: 0`).
- **Member RSVP going.** Run `"$ctl" goto --state "$run" --tab member --actor member --viewport desktop "/e/01J00000000000000000000015"`, `"$ctl" click --state "$run" --tab member --testid "rsvp-going"`, and `"$ctl" wait --state "$run" --tab member --testid "rsvp-confirmed"`. Capture with `"$ctl" capture --state "$run" --tab member --out "$proof/rsvp-confirmed-desktop"`.
- **Second tab and Postgres proof.** Run `"$ctl" goto --state "$run" --tab verify --actor member --viewport mobile "/e/01J00000000000000000000015"`, `"$ctl" wait --state "$run" --tab verify --testid "rsvp-confirmed"`, and `"$ctl" text --state "$run" --tab verify --testid "event-going-count"` (expect `2 of 10 going · 8 of 10 spots left`). Capture with `"$ctl" capture --state "$run" --tab verify --out "$proof/rsvp-confirmed-mobile"`. Run `"$ctl" db --state "$run" rsvps` and confirm `w15-member` has `status: "going"` on `01J00000000000000000000015`.
- **Withdraw.** Run `"$ctl" click --state "$run" --tab member --testid "rsvp-withdraw"` and `"$ctl" wait --state "$run" --tab member --testid "rsvp-going"`. Reload `verify` and confirm `"$ctl" text --state "$run" --tab verify --testid "event-going-count"` contains both `1 of 10 going` and `9 of 10 spots left`.
- **Full-event waitlist.** Run `"$ctl" goto --state "$run" --tab full --actor member --viewport desktop "/e/01J00000000000000000000020"`, `"$ctl" wait --state "$run" --tab full --testid "event-full"`, `"$ctl" click --state "$run" --tab full --testid "waitlist-join"`, and `"$ctl" text --state "$run" --tab full --testid "waitlist-position"` (expect `You're on the waitlist — #1 in line`). Capture with `"$ctl" capture --state "$run" --tab full --out "$proof/rsvp-waitlist-desktop"`. Verify `status: "waitlisted"` in `"$ctl" db --state "$run" rsvps`, then click `--testid "waitlist-leave"` and wait for `--testid "waitlist-join"`.
- **Zero errors.** Run `"$ctl" errors --state "$run"`. The error list is empty.

## Gotchas

- `event-going-count` renders the middot separator between the going count and open spots via CSS (`::before`), so `text --testid event-going-count` returns `1 of 10 going9 of 10 spots left` on an open seat while the rendered page and ARIA snapshot show the separator. Always verify both a second browser view and `db rsvps`.
- Offline runs do not run the Jobs Worker, so the status stays at `Saved. Syncing to Discord.` rather than `Synced to Discord.`
