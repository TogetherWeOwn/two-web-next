<script lang="ts">
import AffiliateDisclosure from "#lib/AffiliateDisclosure.svelte";
import DealCard from "#lib/DealCard.svelte";
import IgdbAttribution from "#lib/IgdbAttribution.svelte";
import JsonLd from "#lib/JsonLd.svelte";
import Shell from "#lib/Shell.svelte";
import { DEALS_MARKDOWN_PATH } from "../../../../src/games/routes";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
</script>

<svelte:head>
  {#if !data.directory && !data.store}
    <link rel="alternate" type="text/markdown" title="Markdown version" href={DEALS_MARKDOWN_PATH} />
  {/if}
</svelte:head>

{#if data.directory}
  <Shell title={data.directory.page === 1 ? "Games" : `Games · Page ${data.directory.page}`} canonical={data.canonical} theme="schedule" mainClass="events-page"
    description="Browse games in the Together We Own catalog for game details, supported platforms, and verified store offers.">
    <h1>Games</h1>
    <p><a href="/deals">Browse game deals</a></p>
    {#if data.directory.games.length}
      <ul class="wrap-anywhere">
        {#each data.directory.games as game (game.slug)}
          <li><a href={`/games/${game.slug}`}>{game.name}</a></li>
        {/each}
      </ul>
      {#if data.directory.page > 1 || data.directory.hasNext}
        <nav aria-label="Game catalog pages">
          {#if data.directory.page > 1}<a rel="prev" href={data.directory.page === 2 ? "/deals?view=games" : `/deals?view=games&page=${data.directory.page - 1}`}>Previous page</a>{/if}
          <span>Page {data.directory.page}</span>
          {#if data.directory.hasNext}<a rel="next" href={`/deals?view=games&page=${data.directory.page + 1}`}>Next page</a>{/if}
        </nav>
      {/if}
    {:else}
      <p>There are no games in the catalog yet.</p>
    {/if}
    <IgdbAttribution />
    {#snippet footerCredit()}<IgdbAttribution />{/snippet}
  </Shell>
{:else}
  <JsonLd testid="catalog-jsonld" json={data.jsonLd} />
  <Shell title={data.store ? `${data.store} game deals` : "Game deals"} canonical={data.canonical} theme="schedule" mainClass="events-page"
    description={data.store
      ? `Current ${data.store} game deals and free games, with the lowest price Together We Own has recorded for each. Check the offer before you buy.`
      : "Compare game deals from verified stores, see the lowest price Together We Own has recorded, and check the current offer before you buy."}>
    <h1>{data.store ? `${data.store} game deals` : "Game deals"}</h1>
    {#if data.gamesEnabled}<p><a href="/deals?view=games">Browse all games</a></p>{/if}
    <nav aria-label="Deals by store">
      {#if data.store}<a href="/deals">All game deals</a>{/if}
      {#each data.stores as store (store.slug)}
        {#if store.name !== data.store}<a href={`/deals?store=${store.slug}`}>{store.name} deals</a>{/if}
      {/each}
    </nav>
    {#if data.deals.length}
      {#if data.hasAffiliateLinks}<AffiliateDisclosure />{/if}
      <ul class="deals-grid" role="list">
        {#each data.deals as deal (deal.id)}
          <li><DealCard {deal} showGame linkGame={data.gamesEnabled} source={data.store ? "store" : "hub"} /></li>
        {/each}
      </ul>
    {:else}
      <p>There are no verified {data.store ? `${data.store} ` : ""}deals available right now.</p>
    {/if}
    <p><a href="/join?source=seo_deals">Join TWO Discord</a></p>
    <IgdbAttribution />
    {#snippet footerCredit()}<IgdbAttribution />{/snippet}
  </Shell>
{/if}

<style>
  .deals-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr));
    gap: 1rem;
    list-style: none;
    padding: 0;
  }

  nav {
    display: flex;
    flex-wrap: wrap;
    gap: 1rem;
  }
</style>
