<script lang="ts">
import Shell from "#lib/Shell.svelte";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
</script>

<Shell title={data.name} canonical={data.canonical} theme="schedule" mainClass="events-page">
  <h1 class="wrap-anywhere">{data.name}</h1>
  {#if data.summary}<p class="wrap-anywhere">{data.summary}</p>{/if}
  <p>Game data from <a href="https://www.igdb.com/">IGDB.com</a>.</p>
</Shell>
