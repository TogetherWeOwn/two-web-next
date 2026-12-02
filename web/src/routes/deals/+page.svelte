<script lang="ts">
import AffiliateDisclosure from "#lib/AffiliateDisclosure.svelte";
import DealCard from "#lib/DealCard.svelte";
import JsonLd from "#lib/JsonLd.svelte";
import Shell from "#lib/Shell.svelte";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
</script>

<JsonLd testid="catalog-jsonld" json={data.jsonLd} />
<Shell title="Game deals" canonical={data.canonical} theme="schedule" mainClass="events-page"
  description="Compare game deals from verified stores, see the lowest price Together We Own has recorded, and check the current offer before you buy.">
  <h1>Game deals</h1>
  {#if data.gameDirectoryEnabled}<p><a href="/games">Browse all games</a></p>{/if}
  {#if data.deals.length}
    {#if data.hasAffiliateLinks}<AffiliateDisclosure />{/if}
    <ul class="deals-grid" role="list">
      {#each data.deals as deal (deal.id)}
        <li><DealCard {deal} showGame linkGame={data.gamesEnabled} /></li>
      {/each}
    </ul>
    <p>Game data from <a href="https://www.igdb.com/">IGDB.com</a>.</p>
  {:else}
    <p>There are no verified deals available right now.</p>
  {/if}
  <p><a href="/join?source=seo_deals">Join TWO Discord</a></p>
</Shell>

<style>
  .deals-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr));
    gap: 1rem;
    list-style: none;
    padding: 0;
  }
</style>
