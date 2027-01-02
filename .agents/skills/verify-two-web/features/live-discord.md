# See Discord change on an open page

An open page shows live voice counts, online counts, and Discord scheduled events, updates without reloading as Discord or RSVPs change, enforces member privacy hides, and drops stale names when updates fail.

## Sub-features

- `live-guest` shows a visitor the total in voice without ever naming anyone.
- `live-member` shows room counts and names only visible members with a site profile once the bot reports who is hidden.
- `live-event` shows the event's voice room with 24-pixel avatars and keeps the member signed in.
- `live-visitor` keeps both going counts on a visitor's event page current.
- `live-pace` batches bursts of changes into one event-page refresh every 8 seconds and keeps the "Updated" age accurate.
- `live-join` updates online presence on `/join`.
- `live-recovery` catches up after a Worker restart and an offline browser spell without reloading.
- `live-limit` caps one address at 50 live WebSocket connections.
- `live-down` reports unavailable voice numbers when the bot stops.
- `live-stale` strips names within 42 seconds when an open page cannot confirm them while keeping room counts.

## How to get to it (user POV)

- Open `/`, `/join`, or `/e/[key]` and leave the tab open while voice rooms, RSVPs, or privacy settings change.

## Driving it with Playwright

Preconditions:

- `npm --prefix web run build` has produced `web/.svelte-kit/cloudflare/_worker.js`.
- `DATABASE_URL` points at the disposable test database and [Doctor](../SKILL.md#doctor) passes. The helper signs synthetic bot feeds with a test key and posts them to the local Worker.

```bash
"$skill/visit-live.mjs" "$proof/live" | tee "$proof/live.log"
```

- **Down.** Before the bot's first post, expect **Voice numbers are not available right now.** and no numbers.
- **Change.** Start the bot, join voice, publish a Discord event, fill the event's room, and change the online count. Expect each open page to update without a full navigation.
- **Going.** RSVP and withdraw as a member. Expect both counts on the visitor's open event page and on a tab whose session cookie was cleared to follow cleanly.
- **Private.** Confirm nobody is named until `hidden_ids` is sent. Hide a member in Discord and on their site profile and confirm their name disappears from open pages while the count stays. End an event and confirm its voice rooms disappear.
- **Recovery.** Restart the Worker and toggle the browser offline and back. Expect the open page to catch up without reloading.

To test error-induced staleness (`503`, `410`, `403`, offline, unanswered requests, lost messages) and two-minute frozen feeds:

```bash
"$skill/visit-live-stale.mjs" "$proof/stale" | tee "$proof/stale.log"
"$skill/visit-live-stale.mjs" --frozen "$proof/frozen" | tee "$proof/frozen.log"
```

- **Stale.** Expect every name to disappear within 42 seconds while counts stay, visible names and 24-pixel avatars to return after recovery, and a guest page without names to make no extra reads.

## Gotchas

- **they withdraw at once** can take up to 8 seconds because the event page paces updates right after an earlier refresh.
- Measured delays exclude real Discord and network latency; they cover the signed ingest post, `LiveHub`, WebSocket broadcast, page refresh, and DOM update.
- The standalone `visit-live.mjs` run intentionally leaves Discord widget and scheduled-events upstreams unreachable, so its log records those expected fallbacks.
