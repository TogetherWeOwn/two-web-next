# Event seat action outlines

Kit event detail (`EventDetail.svelte`) and the cancelled view
(`EventGone.svelte`) now outline their secondary actions with the Ember control
line (`--color-border`, #85766b) instead of the 14% hairline. Focus uses
`--color-focus-ring`. In forced colors, the action border is `ButtonText` and
the focus outline is `Highlight`.

| Surface | Hairline before | Control line after | Focus ring |
| --- | --- | --- | --- |
| Seat card / record (`--color-g2`) | 1.49:1 | 3.83:1 | 8.02:1 |
| Hover (`--color-g3`) | n/a | 3.46:1 | 7.24:1 |
| Mobile seat bar (`--color-g1` at 94%) | n/a | 4.09:1 (3.49:1 over white) | 8.57:1 |

The captures render the real SSR-compiled components with
`ci/kit-hydration-harness.mjs`, the built Tailwind `app.css` and the real
`public/` assets. Scripts are off. The scheduled event uses
`test/fixtures/kit-lifeline.svelte` (state `upcoming`). The cancelled event
uses a fixture model with a next date. Desktop captures are 1280×800 and
mobile captures are 390×844. "Before" images come from `origin/main`.

On mobile, a Tab walk across all 17 focus stops of the scheduled event left
no focused outline under the sticky seat bar.
