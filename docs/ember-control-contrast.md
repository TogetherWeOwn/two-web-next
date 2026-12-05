# Ember control contrast

The shared controls serve visitors browsing the site and members managing their
profiles. At 1280×800 and 390×844, visitors should be able to identify an
outlined action, tell which view is selected, and follow keyboard focus.
The controls retain the layout, type, labels and semantics from the
[Ember palette rollout](https://github.com/TogetherWeOwn/two-web-next/pull/3314).
The [vendored Ember tokens](../vendor/design-kit/tokens.css) supply the colors.

## Computed contrast

Ratios use [WCAG relative luminance](https://www.w3.org/TR/WCAG22/#dfn-contrast-ratio)
for the listed sRGB pairs. The ground range uses `g0` through `g4`.
The shell halo is darker than `g4` in relative luminance.
For a cue on a filled control, compare the cue against the
fill. For an outline or a filled selection, compare its outer edge against the
adjacent ground. Normal text needs 4.5:1 and required non-text cues need 3:1.

| State | Cue and adjacent colors | Cue ratio | Label contrast |
| --- | --- | ---: | ---: |
| Outlined button, chip, menu trigger or segment group | `t3` against `g0`–`g4` | 4.52–6.90:1 | `t2` or `t1` ≥ 7.45:1 |
| Selected tab or chip, open menu or checked switch | `ember` fill against `g0`–`g4` | 5.93–9.04:1 | `on-accent` on `ember` 9.15:1 |
| Current navigation link or game sort | `ember` underline against `g0`–`g4` | 5.93–9.04:1 | `t1` ≥ 11.01:1 |
| Primary action at rest | `ember` to `accent-hi` fill against `g0`–`g4` | 5.93–9.97:1 | `on-accent` 9.15–10.08:1 |
| Hovered or pressed primary or selected control | `on-accent` underline or inset against `ember` or `accent-hi` | 9.15–10.08:1 | 9.15–10.08:1 |
| Hovered or pressed outlined control | Underline, inset or strengthened border against `g0`–`g4` | ≥ 7.45:1 | ≥ 7.45:1 |
| Keyboard focus | Offset `focus-ring` against `g0`–`g4`; `focus-ring-on-accent` against `ember` | 5.93–9.04:1; 9.15:1 | Inherits the control state |
| Unchecked profile switch | `t3` track edge and `t1` thumb against `g3`; edge against outer `g2` | 5.53:1 and 13.45:1; 6.12:1 | `t1` on `g2` 14.89:1 |
| Hovered or pressed profile switch | `t1` inset against unchecked `g3`; `on-accent` inset against checked `ember` | 13.45:1; 9.15:1 | `t1` on `g2` 14.89:1 |
| Saved button | `ok` edge against `g0`–`g4` and `ok-bg` | ≥ 6.64:1 | `ok` on `ok-bg` 8.22:1 |
| Game filter choices and fields | `t3` outline against `g2`; UA checkbox and radio marks with Ember accent | Outline 6.12:1 | `t1` on `g2` 14.89:1 |
| Forced colors | System outlines, current-item underline and native checkbox | User palette | User palette |

The [Kit browser spec](../e2e/kit-parity/ember-token-evidence.spec.ts) captures the
homepage, Events and About routes plus synthetic games and member profile views.
It checks selected tabs, current navigation in forced colors, the current game
sort, and keyboard focus and checked states on the owner-profile switch. Hono
visual, Lighthouse and accessibility gates exercise Hono routes.
