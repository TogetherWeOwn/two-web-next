# The last column on /events rows for a signed-in member

Rendered from the page's own loader and Svelte components in Chromium, with made-up events and answers. "Before" is main at 913513559. Sizes are width x height in px, then the gap to the card's right edge.

## The four events the design draws

| Event | Width | Before | After |
|---|---|---|---|
| cs2 | 1440 | nothing | Going (tag), 55 x 25, 21 |
| rl | 1440 | nothing | RSVP (link), 59 x 36, 21 |
| fg | 1440 | nothing | RSVP (link), 59 x 36, 21 |
| wt | 1440 | nothing | RSVP (link), 59 x 36, 21 |
| cs2 | 781 | nothing | Going (tag), 55 x 25, 21 |
| rl | 781 | nothing | RSVP (link), 59 x 36, 21 |
| fg | 781 | nothing | RSVP (link), 59 x 36, 21 |
| wt | 781 | nothing | RSVP (link), 59 x 36, 21 |
| cs2 | 390 | nothing | Going (tag), 55 x 25, 274 |
| rl | 390 | nothing | RSVP (link), 59 x 36, 270 |
| fg | 390 | nothing | RSVP (link), 59 x 36, 270 |
| wt | 390 | nothing | RSVP (link), 59 x 36, 270 |
| cs2 | 320 | nothing | Going (tag), 55 x 25, 204 |
| rl | 320 | nothing | RSVP (link), 59 x 36, 200 |
| fg | 320 | nothing | RSVP (link), 59 x 36, 200 |
| wt | 320 | nothing | RSVP (link), 59 x 36, 200 |

## Other states

| Event | Width | Before | After |
|---|---|---|---|
| wait | 1440 | nothing | Waitlisted (tag), 91 x 25, 21 |
| full | 1440 | nothing | RSVP (link), 59 x 36, 21 |
| pause | 1440 | nothing | Going (tag), 55 x 25, 21 |
| pause2 | 1440 | nothing | nothing |
| gone | 1440 | nothing | nothing |
| discord-42 | 1440 | RSVP in Discord (link), 138 x 36, 21 | RSVP in Discord (link), 138 x 36, 21 |
| wait | 781 | nothing | Waitlisted (tag), 91 x 25, 21 |
| full | 781 | nothing | RSVP (link), 59 x 36, 21 |
| pause | 781 | nothing | Going (tag), 55 x 25, 21 |
| pause2 | 781 | nothing | nothing |
| gone | 781 | nothing | nothing |
| discord-42 | 781 | RSVP in Discord (link), 138 x 36, 21 | RSVP in Discord (link), 138 x 36, 21 |
| wait | 390 | nothing | Waitlisted (tag), 91 x 25, 238 |
| full | 390 | nothing | RSVP (link), 59 x 36, 270 |
| pause | 390 | nothing | Going (tag), 55 x 25, 274 |
| pause2 | 390 | nothing | nothing |
| gone | 390 | nothing | nothing |
| discord-42 | 390 | RSVP in Discord (link), 138 x 36, 191 | RSVP in Discord (link), 138 x 36, 191 |
| wait | 320 | nothing | Waitlisted (tag), 91 x 25, 168 |
| full | 320 | nothing | RSVP (link), 59 x 36, 200 |
| pause | 320 | nothing | Going (tag), 55 x 25, 204 |
| pause2 | 320 | nothing | nothing |
| gone | 320 | nothing | nothing |
| discord-42 | 320 | RSVP in Discord (link), 138 x 36, 121 | RSVP in Discord (link), 138 x 36, 121 |

## Checks

- Pages that scroll sideways: 0 of 16.
- Script errors: 0.
- Column unchanged after switching to Calendar and back to List without a page load: 8 of 8.
- RSVP items shown in the month view: 0.
- Page opened by the Rocket League "RSVP" link: /e/rl.
- Visitor pictures at 1440, 781, 390 and 320 px are byte-identical before and after, for both sets.
