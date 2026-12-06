# Featured editor visual evidence

Full-page Chromium 156.0.8078.4 captures at desktop (1280×800 viewport) and
mobile (390×844 viewport). The fixture renders the Kit route components with
a synthetic scheduled slot and a fixed preview clock. The before captures
use base commit `dda9bf875`. JavaScript is disabled for the captures.

| State | Before desktop | Before mobile | After desktop | After mobile |
| --- | --- | --- | --- | --- |
| Create | [1280](before-create-1280.png) | [390](before-create-390.png) | [1280](after-create-1280.png) | [390](after-create-390.png) |
| Scheduled slot and saved UTC window | [1280](before-scheduled-1280.png) | [390](before-scheduled-390.png) | [1280](after-scheduled-1280.png) | [390](after-scheduled-390.png) |
| Long unbroken saved content | | | [1280](after-long-1280.png) | [390](after-long-390.png) |

The after captures show keyboard focus on Body in Create and Delete this slot
in the scheduled editor. Axe found zero color-contrast violations and zero
incomplete color-contrast measurements across the six after captures. Every
after state fit the viewport without horizontal page overflow.
