# Kit Join attempt detail visual evidence

Moderators use this page to read one attempt's outcome, UTC timestamp and support
identifiers, then return to the list. The existing Outcome and Trace lists use
the pinned Ember 14 px admin text, h3 page title, raised surface, and neutral
borders. Labels sit beside values on desktop and immediately above them on
mobile. UTC timestamps and trace identifiers use the data font and can wrap.
The return link uses the Ember accent and focus roles. The design follows the
[Ember v0.3.1 admin template][design] and Rick7C2's [Kit Activity log][activity].
The scope is the detail view. Existing route access, auditing, redaction,
read-only markup, and shared chrome are outside the presentation change.

[design]: https://github.com/TogetherWeOwn/two-design-kit/blob/v0.3.1/docs/templates.md#t9-admin-density
[activity]: https://github.com/TogetherWeOwn/two-web-next/pull/2494

| State | 1280×800 | 390×844 |
| --- | --- | --- |
| Populated before | [Desktop](before-1280-populated.png) | [Mobile](before-390-populated.png) |
| Populated with a long request ID | [Desktop](after-1280-populated.png) | [Mobile](after-390-populated.png) |
| Missing source and trace IDs | [Desktop](after-1280-missing.png) | [Mobile](after-390-missing.png) |
| Keyboard focus on the return link | [Desktop](after-1280-keyboard.png) | [Mobile](after-390-keyboard.png) |

All eight screenshots were opened and reviewed. The baseline clips the long
request ID at both widths. After the change, every field fits the page at both
widths and the full ID wraps inside the panel. Missing values retain their labels
and em dashes. Axe reported zero contrast violations or incomplete results in the
detail content in all four after states. The link text and its 2 px focus outline
have 8.57:1 contrast against the canvas. Tab through the skip link to the return
link and press Enter to issue the existing `GET /admin/join-attempts`.

With the locked root and Kit dependencies and Playwright Chromium installed,
run the targeted capture from the repository root.

```sh
node docs/evidence/kit-join-attempt-detail/capture.mjs c3407021b20d130979c3625332ffb496646ba2e8
```

The fixture server-renders the actual Svelte view and AdminShell into the Kit
document with their styles. Chromium intercepts every request. The view data is
synthetic, a fixture CSP disables page scripts, and the return destination is a
stub. This covers presentation and native navigation. Route admission, auditing,
and the database are covered separately by the existing installed-worker parity
fixture. The Hono accessibility, Lighthouse, and visual jobs did not exercise
this Kit route.
