# See Discord change on an open page

An open page shows how many people are in voice, how many members are online and Discord's events, and updates by itself when they change.

## Sub-features

- `live-guest` shows a visitor the total in voice, never a name.
- `live-member` shows a member how many people are in each room they can see. It names them only once the bot says who is hidden, and never anyone who is or who has no site profile.
- `live-event` shows the event's voice room on its page, with an avatar for each name, and keeps the member signed in.
- `live-visitor` keeps both going counts on a visitor's event page current.
- `live-pace` turns a rush of changes into one event page update every 8 seconds, and keeps the page's "Updated" age true while it waits.
- `live-join` shows who is online on `/join`.
- `live-recovery` catches up after a site restart and a lost connection.
- `live-limit` stops one address at 50 connections, so it cannot use up everyone's.
- `live-down` says the numbers are not available when the bot stops.
- `live-stale` takes names off an open page that cannot confirm them. The counts stay.

## How to get to it (user POV)

Open `/`, `/join` or an event page and leave it open. Join a voice room in Discord.

## Driving it with Playwright

Preconditions: The [game doctor](../SKILL.md#doctor) passes. The helper plays the bot: it signs posts with a test key and sends them to the Worker.

```bash
two_web_local env DATABASE_URL="$DATABASE_URL" "$skill/visit-live.mjs" "$proof/live" | tee "$proof/live.log"
```

- **Down.** Before the bot's first post, expect **Voice numbers are not available right now.** and no numbers.
- **Change.** The bot starts, someone joins voice, an event appears, the event's room fills and the online count changes. Each time, expect the open page to change without a reload.
- **Going.** A member RSVPs and withdraws. Expect both counts on the visitor's open event page to follow, with no warning. Expect the same on a page whose sign-in has ended.
- **Private.** Nobody in voice is named until the bot says who is hidden. When someone hides, in Discord or on their own profile, their name leaves the open page. When an event ends, so do its rooms. A visitor never sees a name or the room that only staff can see.
- **Recovery.** Restart the Worker, then take the browser offline and back. Expect the open page to catch up without a reload.

The log ends with the delay of each change in milliseconds.

A page that shows names asks the site again after 30 seconds without an update. It drops them when any update fails. The second helper breaks open pages with a 503, a 410, a 403, a lost connection, an unanswered request and a lost message, then repairs them. With `--frozen` it stops the bot for two minutes.

```bash
two_web_local env DATABASE_URL="$DATABASE_URL" "$skill/visit-live-stale.mjs" "$proof/stale" | tee "$proof/stale.log"
two_web_local env DATABASE_URL="$DATABASE_URL" "$skill/visit-live-stale.mjs" --frozen "$proof/frozen" | tee "$proof/frozen.log"
```

- **Stale.** Expect every name to be gone within 42 seconds and each count to stay. Expect the names of people who may still be shown to return after the repair, and a page without names to ask nothing extra. Each name on the homepage and the event page has a 24-pixel avatar with its picture, and the avatar leaves with the name.

## Gotchas

- **they withdraw at once** takes up to 8 seconds, because the page updated a moment before. The other delays start from a quiet page.
- The delays leave out Discord, the bot and the network. They cover the signed post, the hub, the socket, the page's own request and the update on screen.
- The Discord widget and the scheduled events fallback cannot be reached here, so the log shows them failing.
