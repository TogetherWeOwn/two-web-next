<script lang="ts">
import type { Snippet } from "svelte";
import { dealsLink } from "#lib/catalog-nav.ts";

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
