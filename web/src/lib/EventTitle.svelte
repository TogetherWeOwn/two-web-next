<script lang="ts">
import AccentFont from "#lib/AccentFont.svelte";

let { title }: { title: string } = $props();

// "Raid Night: Deep Rock Galactic" sets the part after the colon in the accent face.
const colon = $derived(title.indexOf(": "));
</script>

{#if colon > 0}<AccentFont />{title.slice(0, colon + 1)} <em>{title.slice(colon + 2)}</em>{:else}{title}{/if}
