# Kit Hotzones focus and current page

## Design contract

Community visitors use Hotzones to choose a period and compare aggregate joins,
voice and games activity. The primary action is changing the period with the
native GET form. The overview identifies **All hot zones** as the current page
and each detail page identifies its signal. The links keep the chosen period.

The schedule shell keeps its typography, vertical overview links and inline
signal links. Use the existing Ember accent and on-accent colors for the current
link and selected period text. Keep a heavier underline on the current link in
forced colors, and use the Ember focus token for the picker, links and labelled
scroll regions. At 1280×800 and 390×844, wide grids scroll within their region.
Check all four pages with empty and populated grids. Scope covers the Kit
controls and current state. Shared controls and heatmap layout are outside this
change. [Previous Hotzones captures](../hotzones-header/README.md) ·
[Schedule navigation and grid styles](../../../public/schedule-theme.css) ·
[Ember token roles](../../../web/src/ember-theme.css)

## Captures

Each comparison contains the index and all three signal pages with empty and
populated grids for `?season=2026-02`. The focus images show the empty index
and populated joins grid. The wide screenshots are cropped to the area around
the controls when assembled into the comparisons. All six images were opened.

| Viewport | Before | After | Keyboard focus |
| --- | --- | --- | --- |
| Desktop (1280×800) | [Before](desktop-before.png) | [After](desktop-after.png) | [Before and after](desktop-focus.png) |
| Mobile (390×844) | [Before](mobile-before.png) | [After](mobile-after.png) | [Before and after](mobile-focus.png) |

The selected-link text measured **9.15:1** against the Ember fill. The fill and
focus ring measured **8.57:1** against the page. The focused input and Apply
button text measured **14.89:1** against the raised surface. The narrow grid had
its own horizontal overflow while the document matched the viewport width.
The weekday labels overlap the first hour column in the before and after
fixtures. This is a grid layout issue outside the control-state scope.

The visual fixture compiles the actual Kit components with the locked Svelte
compiler, serves their CSS and the public schedule styles, and supplies
synthetic aggregate cells to the normal components. Chromium runs without
page JavaScript or remote services. The [browser spec](../../../e2e/hotzone-period-picker.spec.ts)
checks Tab focus, arrow-key panning at 390px, the single current page, text and
indicator contrast, and the forced-colors selection and focus cues. The separate
period acceptance test uses the real loaders.

The Hono accessibility, Lighthouse and public-page visual gates exercise their
Hono routes. The Kit fixture provides the Hotzones evidence. No visual baseline
changed.
