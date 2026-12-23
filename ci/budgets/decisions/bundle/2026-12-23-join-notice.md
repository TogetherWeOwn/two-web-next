# Join notice in the session-expired islands and the shared theme

Every sign-in link must follow the approved age, region and terms notice,
including the links that three islands build after a session expires. The
islands cannot import the server's copy, so each carries the 160-character
sentence and its two links. The shared theme gains the notice styles.

| Asset | Before | After | Old ceiling | New ceiling |
| --- | --- | --- | --- | --- |
| `admin-event-editor.js` raw / gzip | 2,043 / 1,016 | 2,499 / 1,239 | 2,048 / 1,024 | 3,584 / 1,792 |
| `member-profile.js` raw / gzip | 15,628 / 5,463 | 16,070 / 5,656 | 15,872 / 5,632 | 20,480 / 7,168 |
| `rsvp-button.js` raw / gzip | 17,301 / 5,030 | 17,715 / 5,227 | 17,408 / 5,120 | 22,528 / 6,656 |
| `theme.css` gzip | 3,582 | 3,703 | 3,584 | 4,608 |

New ceilings are the measured size times 1.25, rounded up. The raw ceiling
for `theme.css` does not change.
