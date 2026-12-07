---
title: UI Consistency
include:
  - "web/src/**/*.svelte"
  - "src/**/*.tsx"
---

- UI holds at desktop (1280×800) and phone (390×844) widths.
- Every view keeps labels, focus order and contrast, and passes the axe checks (`npm run a11y`).
- Colours, spacing and type come from the TWO design tokens, not one-off values.
