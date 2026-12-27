<script lang="ts">
import type { livePage } from "../../../src/discord-live/reader";

/**
 * Keeps this page's `data-live` parts current while it is open. Put one on a
 * page and pass the `live` value from its load. Each part needs its own name,
 * the same on every render, and should hold no script-driven controls.
 */
let { live }: { live: ReturnType<typeof livePage> | undefined } = $props();
const island = '<script src="/islands/live.js" defer></' + "script>";
</script>

{#if live}
  <div
    hidden
    data-live-rev={live.rev}
    data-live-age={live.ageMs}
    data-live-going={live.going && JSON.stringify(live.going)}
  ></div>
  {@html island}
{/if}
