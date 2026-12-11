<script lang="ts">
import AffiliateDisclosure from "#lib/AffiliateDisclosure.svelte";
import DealCard from "#lib/DealCard.svelte";
import IgdbAttribution from "#lib/IgdbAttribution.svelte";
import JsonLd from "#lib/JsonLd.svelte";
import Shell from "#lib/Shell.svelte";
import { DEALS_MARKDOWN_PATH } from "../../../../src/games/routes";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();

type Price = "free" | "low" | null;

const price = $derived<Price>(data.freeOnly ? "free" : data.lowOnly ? "low" : null);

function dealsHref(store: string | null, price: Price) {
  const params = new URLSearchParams();
  if (store) params.set("store", store);
  if (price) params.set("price", price);
  return params.size ? `/deals?${params}` : "/deals";
}
</script>

<svelte:head>
  {#if !data.directory && !data.store && !price}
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
  {#if data.jsonLd}<JsonLd testid="catalog-jsonld" json={data.jsonLd} />{/if}
  <Shell title={data.store ? `${data.store} game deals` : "Game deals"} canonical={data.canonical} theme="schedule" scheduleStyles={false} mainClass="deals-page"
    description={data.store
      ? `Current ${data.store} game deals and free games, with the lowest price Together We Own has recorded for each. Check the offer before you buy.`
      : "Compare game deals from verified stores, see the lowest price Together We Own has recorded, and check the current offer before you buy."}>
    <h1 class="deals-heading">{data.store ? `${data.store} game deals` : "Game deals"}</h1>
    {#if data.gamesBrowseHref}<p><a href={data.gamesBrowseHref}>Browse all games</a></p>{/if}
    <nav aria-label="Deals by store">
      {#if data.store}<a href={dealsHref(null, price)}>All game deals</a>{/if}
      {#each data.stores as store (store.slug)}
        {#if store.slug !== data.storeSlug}<a href={dealsHref(store.slug, price)}>{store.name} deals</a>{/if}
      {/each}
    </nav>
    <search class="price-filter" aria-label="Deals by price">
      <a href={dealsHref(data.storeSlug, null)} aria-current={price ? undefined : "true"}>All prices</a>
      <a href={dealsHref(data.storeSlug, "free")} aria-current={price === "free" ? "true" : undefined}>Free only</a>
      <a href={dealsHref(data.storeSlug, "low")} aria-current={price === "low" ? "true" : undefined}>At recorded low</a>
    </search>
    {#if data.deals.length}
      {#if data.hasAffiliateLinks}<AffiliateDisclosure />{/if}
      <ul class="deals-grid" role="list">
        {#each data.deals as deal (deal.id)}
          <li><DealCard {deal} showGame linkGame={data.gamesEnabled} source={data.store ? "store" : "hub"} /></li>
        {/each}
      </ul>
    {:else if price}
      <p>There are no verified {price === "free" ? "free" : "recorded-low"} {data.store ? `${data.store} ` : ""}offers right now. <a href={dealsHref(data.storeSlug, null)}>Show all prices</a>.</p>
    {:else}
      <p>There are no verified {data.store ? `${data.store} ` : ""}deals available right now.</p>
    {/if}
    <p><a href="/join?source=seo_deals">Join TWO Discord</a></p>
    <IgdbAttribution />
    {#snippet footerCredit()}<IgdbAttribution />{/snippet}
  </Shell>
{/if}

<style>
  .deals-heading {
    font-size: min(11.25vw, clamp(3rem, 7vw, 5rem));
    margin: 0.5rem 0 1rem;
  }

  /* Include links rendered by the deal cards, disclosure and attribution. */
  :global(.deals-page a:not(.btn)) {
    min-height: 44px;
    display: inline-flex;
    align-items: center;
  }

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

  .price-filter {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-block: 0.75rem 1rem;
  }

  .price-filter a {
    padding: 0.25rem 0.75rem;
    border: 1px solid var(--color-lobby-line);
    border-radius: 0.5rem;
  }

  .price-filter a[aria-current="true"] {
    background: var(--color-lobby-raised);
    border-color: currentColor;
    font-weight: 700;
    text-decoration: none;
  }
</style>
