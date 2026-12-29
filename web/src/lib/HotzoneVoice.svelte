<script lang="ts">
import type { VoiceHours } from "../../../src/hotzones/voice";
import HotzoneGrid from "./HotzoneGrid.svelte";

let { hours }: { hours: VoiceHours } = $props();

const day = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" });
</script>

{#if hours.state === "unavailable"}
  <p>Voice activity is unavailable right now.</p>
{:else if hours.state === "counting"}
  <p>Not enough data yet. We show this after four full weeks of voice activity.</p>
{:else}
  <p>Average number of people in voice during each hour, over the four weeks to {day.format(new Date(hours.through))}. The period you choose does not change it.</p>
  <HotzoneGrid cells={hours.cells} caption="Average number of people in voice" decimals={1} />
{/if}
