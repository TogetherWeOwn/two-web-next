<script lang="ts">
/**
 * Keeps this page's `data-live` parts current while it is open. Put one on a
 * page and pass the `live` value from its load. Each part needs its own name,
 * the same on every render, and should hold no script-driven controls.
 */
let { live }: { live: { rev: string; ageMs: number | null } | null | undefined } = $props();
const island = '<script src="/islands/live.js" defer></' + "script>";
</script>

{#if live}
  <div hidden data-live-rev={live.rev} data-live-age={live.ageMs}></div>
  {@html island}
{/if}
