<script lang="ts">
let { title }: { title: string } = $props();

// "Raid Night: Deep Rock Galactic" sets the part after the colon in the accent face.
const colon = $derived(title.indexOf(": "));
</script>

<svelte:head>
  {#if colon > 0}
    <link rel="preload" href="/fonts/instrument-serif-latin-400-italic.woff2" as="font" type="font/woff2" crossorigin="anonymous" />
  {/if}
</svelte:head>

{#if colon > 0}{title.slice(0, colon + 1)} <em>{title.slice(colon + 2)}</em>{:else}{title}{/if}
