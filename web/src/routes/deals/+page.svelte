<script lang="ts">
import AffiliateDisclosure from "#lib/AffiliateDisclosure.svelte";
import Shell from "#lib/Shell.svelte";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
</script>

<Shell title="Game deals" canonical={data.canonical} theme="schedule" mainClass="events-page">
  <h1>Game deals</h1>
  {#if data.deals.length}
    <AffiliateDisclosure />
    <ul>
      {#each data.deals as deal (deal.id)}
        <li><a href={deal.href} rel="sponsored noopener">{deal.game} at {deal.store}</a> · {deal.price}</li>
      {/each}
    </ul>
    <p>Game data from <a href="https://www.igdb.com/">IGDB.com</a>.</p>
  {:else}
    <p>There are no verified deals available right now.</p>
  {/if}
</Shell>
