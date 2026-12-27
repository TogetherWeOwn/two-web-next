<script lang="ts">
import type { Snippet } from "svelte";
import { useSite } from "#lib/site-context.ts";

let { credit }: { credit?: Snippet } = $props();

const site = useSite();
</script>

<footer class="ember-foot">
  <div class="ember-foot-row">
    <p>Together We Own · adult gaming community <span>© TWO Gaming LLC</span></p>
    <nav aria-label="Footer">
      {#if site().dealsLinked}<a href="/deals">Game deals</a>{/if}
      <a href="/about">About</a>
      <a href="/faq">FAQ</a>
      <a href="/rules">House rules</a>
      <a href="/privacy">Privacy</a>
      <a href="/terms">Terms</a>
    </nav>
    {#if credit}<div class="ember-foot-credit">{@render credit()}</div>{/if}
  </div>
</footer>
