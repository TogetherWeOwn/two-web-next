<script lang="ts">
import type { HotzoneSignal } from "../../../src/hotzones/aggregates";

let { current, query }: { current: HotzoneSignal | null; query: string } = $props();

const links: [HotzoneSignal | null, string][] = [
  [null, "All"],
  ["voice", "Voice"],
  ["games", "Games"],
  ["joins", "Joins"],
];
</script>

<nav class="segments" aria-label="Hot zones">
  {#each links as [signal, label] (label)}
    <a href="/hotzones{signal ? `/${signal}` : ''}{query}" aria-current={signal === current ? "page" : undefined}>{label}</a>
  {/each}
</nav>
