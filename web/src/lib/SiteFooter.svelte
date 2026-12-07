<script lang="ts">
import type { Snippet } from "svelte";
import { dealsLink } from "#lib/catalog-nav.ts";

// The content theme renders leaf-CSS classes only (Hono parity): the served
// content leaf carries no layout stylesheet (transformContentLeafChunk strips
// it), so Tailwind utilities would arrive unstyled. The leaf block's
// .base-theme footer rule owns the content footer instead. Every other theme
// takes the pinned Ember footer roles from the .site-footer rules in
// src/app.css. Defaults to the Ember chrome so direct users outside Shell keep
// the styled rendering.
let {
  theme = null,
  footerCredit,
}: {
  theme?: "home" | "event" | "content" | "join" | "profile" | "schedule" | null;
  footerCredit?: Snippet;
} = $props();

const dealsLinked = dealsLink();
const footerClass = $derived(theme === "content" ? "" : "site-footer");
</script>

<!-- Original footer chrome: Ember roles, never pasted Plus markup. Legal and
  community links are the production set. -->
<footer class={footerClass}>
  Together We Own · adult gaming community <span>· © TWO Gaming LLC</span>
  <nav aria-label="Site">
    {#if dealsLinked()}<a href="/deals">Game deals</a>{/if}
    <a href="/about">About</a> <a href="/faq">FAQ</a> <a href="/rules">House rules</a>
    <a href="/privacy">Privacy</a>
    <a href="/terms">Terms</a>
  </nav>
  {@render footerCredit?.()}
</footer>
