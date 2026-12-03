<script lang="ts">
import type { Snippet } from "svelte";
import { dealsLink } from "#lib/catalog-nav.ts";

// The content theme renders leaf-CSS classes only (Hono parity): the served
// content leaf carries no layout stylesheet (transformContentLeafChunk strips
// it), so Tailwind utilities would arrive unstyled. The leaf block's
// .base-theme footer rule owns the content footer instead. Every other theme
// keeps the Open Lobby tokens. Defaults to the token chrome so direct users
// outside Shell keep today's rendering.
let {
  theme = null,
  footerCredit,
}: {
  theme?: "home" | "event" | "content" | "join" | "profile" | "schedule" | null;
  footerCredit?: Snippet;
} = $props();

const dealsLinked = dealsLink();
const footerClass = $derived(
  theme === "content" ? "" : "border-t border-lobby-line bg-lobby-raised text-lobby-muted",
);
</script>

<!-- Original footer chrome: Open Lobby surface/muted tokens, never pasted
  Plus markup. Legal and community links are the production set. -->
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
