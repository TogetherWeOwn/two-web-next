# The events view switch and the member pill, measured

Made-up data on a local build. Before is 9ca15482b (live). After is 4c8d2fd29.

## List/Calendar switch on /events

The empty strip is the space between the end of "Calendar" and the right edge of the switch. The search column is a List page with a search.

| Window | List before | List after | Calendar before | Calendar after | Search before | Search after |
|---|---|---|---|---|---|---|
| 320 px | 159 px, strip 0 | 159 px, strip 0 | 159 px, strip 0 | 159 px, strip 0 | 159 px, strip 0 | 159 px, strip 0 |
| 390 px | 229 px, strip 0 | 229 px, strip 0 | 229 px, strip 0 | 229 px, strip 0 | 229 px, strip 0 | 229 px, strip 0 |
| 391 px | 230 px, strip 0 | 230 px, strip 0 | 230 px, strip 0 | 230 px, strip 0 | 230 px, strip 0 | 230 px, strip 0 |
| 480 px | 316.8 px, strip 0 | 316.8 px, strip 0 | 316.8 px, strip 0 | 316.8 px, strip 0 | 316.8 px, strip 0 | 316.8 px, strip 0 |
| 481 px | 317.7 px, strip 163.7 | 154 px, strip 0 | 317.7 px, strip 163.7 | 154 px, strip 0 | 317.7 px, strip 163.7 | 154 px, strip 0 |
| 500 px | 335 px, strip 181 | 154 px, strip 0 | 335 px, strip 181 | 154 px, strip 0 | 335 px, strip 181 | 154 px, strip 0 |
| 640 px | 462.7 px, strip 308.7 | 154 px, strip 0 | 462.7 px, strip 308.7 | 154 px, strip 0 | 462.7 px, strip 308.7 | 154 px, strip 0 |
| 780 px | 157.4 px, strip 3.4 | 154 px, strip 0 | 157.4 px, strip 3.4 | 154 px, strip 0 | 590.4 px, strip 436.4 | 154 px, strip 0 |
| 781 px | 154 px, strip 0 | 154 px, strip 0 | 154 px, strip 0 | 154 px, strip 0 | 154 px, strip 0 | 154 px, strip 0 |
| 1024 px | 154 px, strip 0 | 154 px, strip 0 | 154 px, strip 0 | 154 px, strip 0 | 154 px, strip 0 | 154 px, strip 0 |
| 1440 px | 154 px, strip 0 | 154 px, strip 0 | 154 px, strip 0 | 154 px, strip 0 | 154 px, strip 0 | 154 px, strip 0 |

No page scrolls sideways and no link is cut off at any of these widths, before or after. A 500 px touch screen gives the same numbers.

The switches on Hot zones (1) and the member leaderboard (3) have the same sizes before and after at all 11 widths, with no strip.

## Pill above the live headline, for members

| Value | Design | After |
|---|---|---|
| text | From our Discord · Updated 45 s ago | From our Discord · Updated 1 s ago |
| text size | 12px | 12px |
| text colour | rgb(255, 213, 222) | color(srgb 1 0.833804 0.868471) |
| fill | rgba(58, 26, 34, 0.9) | color(srgb 0.227451 0.101961 0.133333 / 0.9) |
| border | rgba(255, 92, 126, 0.42) | color(srgb 1 0.360784 0.494118 / 0.42) |
| corner | 999px | 999px |
| dot | 7px, rgb(255, 92, 126) | 7px, rgb(255, 92, 126) |

Before, the pill held the club line and the update sat below it on its own line. Visitors still see it that way. When the numbers stop updating, the dot turns yellow.
