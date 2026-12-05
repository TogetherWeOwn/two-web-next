# Kit Featured inventory

Moderators scan slot status, position and UTC windows, then follow a slot title to edit it or use **New featured slot** to create one. The list uses the Activity log’s Ember heading, compact table and focus treatment. New featured slot is the primary action, and Unpublish keeps its named native control with the danger text role. The table keeps Title visible while the remaining columns scroll within the table region. [Activity log](https://github.com/TogetherWeOwn/two-web-next/pull/2494) · [Admin density](https://github.com/TogetherWeOwn/two-design-kit/blob/v0.3.1/docs/templates.md#t9-admin-density) · [Admin table](https://github.com/TogetherWeOwn/two-design-kit/blob/v0.3.1/docs/components.md#i1-admin-table)

| State | Before, 1280×800 | After, 1280×800 | Before, 390×844 | After, 390×844 |
| --- | --- | --- | --- | --- |
| Populated | [Desktop](before-populated-1280.png) | [Desktop](after-populated-1280.png) | [Mobile](before-populated-390.png) | [Mobile](after-populated-390.png) |
| Filtered empty | [Desktop](before-filtered-empty-1280.png) | [Desktop](after-filtered-empty-1280.png) | [Mobile](before-filtered-empty-390.png) | [Mobile](after-filtered-empty-390.png) |

All ten images were opened at their captured viewport sizes. The before render uses `18e6ba175029d8742ee83a78068f9b001ee91789`. Chromium 156 rendered the real SvelteKit loader, list, and layouts with the repository stylesheets, a loopback fixture server, and four invented rows. The fixture substituted the store and moderator context and ran without browser JavaScript or a database.

The populated desktop table fit all five columns. On mobile, Tab focused the scroll region and ArrowRight scrolled to **Last changed** with **Title** still visible. The **Window (UTC)** column also fit beside **Title** when scrolled into view. [Mobile focus and scroll](after-keyboard-scroll-390.png) · [Mobile UTC windows](after-window-390.png)

At both widths, activating the Position heading with Enter reversed the displayed order via GET. Submitting a nonmatching title with **Published** selected kept the descending sort and showed the filtered-empty message. **Clear filters** restored the rows and kept the sort. The fixture exercises reads and native GET navigation.
