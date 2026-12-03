# Game detail visual evidence

Visitors can compare editions, find a verified offer, and see how a game fits their group. The page uses the existing TWO shell, typography, and colors. Desktop puts About and media beside game and community facts. At mobile widths the sections stack and the cover sits beside the title. Empty and legacy records keep the available facts and links. The pricing engine, member reviews, and streaming remain separate work.

The references were [the live TWO game page](https://togetherweown.com/games/cyberpunk-2077) and a supplied text capture of [the GG.deals game page](https://gg.deals/game/cyberpunk-2077/). Camoufox reached a 403 challenge when opening the live GG.deals reference. The capture guided which facts to include.

| State | Desktop 1280 × 800 | Mobile 390 × 844 |
| --- | --- | --- |
| Cyberpunk 2077 before, live | [Desktop](live-before-1280.png) | [Mobile](live-before-390.png) |
| Cyberpunk 2077 after, synthetic fixtures | [Desktop](after-1280.png) | [Mobile](after-390.png) |
| About and media | [Desktop](after-media-1280.png) | [Mobile](after-media-390.png) |
| Global worldwide Steam samples and reviews | [Desktop](worldwide-1280.png) | [Mobile](worldwide-390.png) |
| Global IGDB inputs | [Desktop](worldwide-igdb-1280.png) | [Mobile](worldwide-igdb-390.png) |
| Community, with counts rounded down | [Desktop](community-worldwide-1280.png) | [Mobile](community-worldwide-390.png) |
| Deep Rock Galactic with legacy metadata, no offer and counts below the floor | [Desktop](partial-1280.png) | [Mobile](partial-390.png) |

Camoufox captured the local SvelteKit route against disposable Postgres. The fixture supplied synthetic scores and counts. Eligible accounts with and without Discord membership contributed to Community. The page rounded 14 owners down to 10 and hid a separate game count below 10. The fixture mapped the gallery's two fixture image IDs to Cyberpunk 2077 screenshots from the publisher's Steam listing. Camoufox allowed Vite's inline development stylesheet in the fixture context. Production uses the compiled stylesheet and the existing Content Security Policy. The Hono browser, accessibility, and Lighthouse gates exercise a different renderer.
