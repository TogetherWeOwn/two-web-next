# Timezone planner control evidence

Players use this page to find a shared evening, choose a start time and copy localizable Discord timestamps. The existing planner form and layout are the reference, with the [approved Ember roles](../../../vendor/design-kit/tokens.css) and the [shared focus treatment](../../../assets/theme.css) supplying the control styles. The planner uses the existing desktop columns and mobile stack, typography and 48 px secondary controls. The captured states are a populated form reached by Tab, a required date cleared and submitted with Enter, and the same invalid date with forced colors active.

## Before and after

| Renderer | Desktop, 1280 × 800 | Mobile, 390 × 844 |
| --- | --- | --- |
| Hono | [Three states](hono-1280.png) | [Three states](hono-390.png) |
| Kit | [Three states](kit-1280.png) | [Three states](kit-390.png) |

Chromium rendered the actual Hono and Kit routes with local assets and a fixed four-player query for January 9, 2027. The before panels use the planner stylesheet from `1ccc9eaf3`. The Kit loopback fixture shimmed the unused Cloudflare bindings and allowed Vite's inline development styles. Each comparison was opened and inspected. Kit supplies the danger role. Hono falls back to the same pinned Ember value. The date's error border and offset focus outline are visible together, including the dashed error border in Chromium's forced-colors palette.

## Contrast and behavior

| Renderer and state | Minimum control text | Minimum control boundary | Focus outline |
| --- | ---: | ---: | ---: |
| Hono populated and validation | 8.57:1 | 4.09:1 | 8.57:1 |
| Kit populated and validation | 8.02:1 | 3.83:1 | 8.02:1 |
| Both with forced colors | 13.99:1 | 13.99:1 | 19.04:1 |

Ratios come from rendered colors at both viewports. Control text cleared 4.5:1 and control boundaries and focus cleared 3:1. The fixture retained the 8–11 PM CST shared window, all four local times, all three timestamp strings and the example, Discord and events link destinations. Neither viewport had horizontal overflow.

The [Playwright regression](../../../e2e/kit-parity/parity.spec.ts) runs in the hosted Kit journey parity job. It checks axe text contrast, the Ember border and focus values, native empty-date validation, the dashed forced-colors error border and the system Highlight focus color. An earlier version passed on the loopback Kit fixture before the system color assertion was added. The Hono accessibility, Lighthouse and visual gates cover Hono. The Kit screenshots and browser regression exercise Kit directly.
