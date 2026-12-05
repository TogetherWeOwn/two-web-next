# Game-detail Media thumbnail evidence

Visitors use the Media gallery to skim screenshots and artwork and open a larger image. Keep the existing gallery grid, typography and theme tokens. Reserve the screenshot preset's aspect ratio before images load. Select a thumbnail for the tile width and display density while preserving named links to the larger images and both IGDB credits. The fixture uses four screenshots and three artworks from the public game detail. The [game page](https://togetherweown.com/games/cyberpunk-2077) and [IGDB preset documentation](https://api-docs.igdb.com/#images) provide the content and sizing references.

| Viewport | JPEG baseline | Responsive AVIF | Saved | Largest thumbnail height change before → after |
| --- | ---: | ---: | ---: | ---: |
| Mobile, 390 × 844 at 2× | 209,466 B | 192,976 B | 7.9% | 196.75 → 0 CSS px |
| Desktop, 1280 × 800 at 1× | 209,466 B | 95,743 B | 54.3% | 135.41 → 0 CSS px |

These are cold browser response-body bytes for all seven thumbnails. Chromium 156 reported seven image responses in each run, with identical byte and box measurements on two independent runs. The fixture holds image responses until it can measure reserved boxes, then scrolls through both galleries and measures again. It verifies all seven accessible link names and destinations, keyboard focus, and both IGDB attribution links. JPEG fallback markup and the allowed image routes have separate offline fixture coverage.

| Capture | Before | After |
| --- | --- | --- |
| Mobile screenshots | [Before](before-mobile.jpg) | [After](after-mobile.jpg) |
| Mobile artwork | [Before](before-mobile-artwork.jpg) | [After](after-mobile-artwork.jpg) |
| Desktop Media | [Before](before-desktop.jpg) | [After](after-desktop.jpg) |

From the repository root with the locked root and web dependencies and Playwright's Chromium installed, run the capture against the recorded baseline. It renders the actual Svelte page with fixture data and serves the same downloaded IGDB renditions to both variants. The report lists each response size and hashes the CDN assets so later runs can identify upstream changes.

```sh
node --import tsx ci/measure-kit-game-media.mjs bb12af8c98a2a7a1608bf24986fe65d8121703d9 /tmp/kit-game-media
```

The capture covers the SvelteKit route with scripting disabled. The hosted Hono browser, accessibility and Lighthouse gates exercise their own renderer.
