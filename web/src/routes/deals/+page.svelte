<script lang="ts">
import AffiliateDisclosure from "#lib/AffiliateDisclosure.svelte";
import DealCard from "#lib/DealCard.svelte";
import IgdbAttribution from "#lib/IgdbAttribution.svelte";
import JsonLd from "#lib/JsonLd.svelte";
import Shell from "#lib/Shell.svelte";
import { DEALS_BUDGET_PATTERN } from "../../../../src/games/deals-budget";
import { DEALS_MARKDOWN_PATH } from "../../../../src/games/routes";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();

function dealsHref(store: string | null, freeOnly: boolean) {
  const params = new URLSearchParams();
  if (store) params.set("store", store);
  if (freeOnly) params.set("price", "free");
  return params.size ? `/deals?${params}` : "/deals";
}
</script>

<svelte:head>
  {#if !data.directory && !data.store && !data.freeOnly && !data.budget?.value && !data.budget?.invalid}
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
  <Shell title={data.store ? `${data.store} game deals` : "Game deals"} canonical={data.canonical} theme="schedule" mainClass="events-page"
    description={data.store
      ? `Current ${data.store} game deals and free games, with the lowest price Together We Own has recorded for each. Check the offer before you buy.`
      : "Compare game deals from verified stores, see the lowest price Together We Own has recorded, and check the current offer before you buy."}>
    <h1>{data.store ? `${data.store} game deals` : "Game deals"}</h1>
    {#if data.gamesEnabled}<p><a href="/deals?view=games">Browse all games</a></p>{/if}
    <nav aria-label="Deals by store">
      {#if data.store}<a href={dealsHref(null, data.freeOnly)}>All game deals</a>{/if}
      {#each data.stores as store (store.slug)}
        {#if store.slug !== data.storeSlug}<a href={dealsHref(store.slug, data.freeOnly)}>{store.name} deals</a>{/if}
      {/each}
    </nav>
    <search aria-label="Deals by price">
      <div class="price-filter">
        <a href={dealsHref(data.storeSlug, false)} aria-current={data.freeOnly || data.budget?.value || data.budget?.invalid ? undefined : "true"}>All prices</a>
        <a href={dealsHref(data.storeSlug, true)} aria-current={data.freeOnly ? "true" : undefined}>Free only</a>
      </div>
      {#if data.budget}
        <form method="get" action="/deals" class="budget-form">
          {#if data.freeOnly}<input type="hidden" name="price" value="free" />{/if}
          <label for="deals-price-max">Maximum price (USD)</label>
          <div class="budget-controls">
            <input id="deals-price-max" name="price_max" type="text" inputmode="decimal" autocomplete="off"
              pattern={DEALS_BUDGET_PATTERN} maxlength="7" value={data.budget.value}
              aria-invalid={data.budget.invalid ? "true" : undefined} aria-describedby="deals-budget-help" />
            <button type="submit" class="btn">Apply filter</button>
            {#if data.budget.value || data.budget.invalid}<a href={dealsHref(null, data.freeOnly)}>Clear maximum price</a>{/if}
          </div>
          <p id="deals-budget-help">
            {#if data.budget.invalid}Enter one amount from $0 to $1,000 with up to two decimal places.{:else}Up to $1,000 with two decimal places. Use 0 for free offers.{/if}
          </p>
        </form>
      {/if}
    </search>
    {#if data.deals.length}
      {#if data.hasAffiliateLinks}<AffiliateDisclosure />{/if}
      <ul class="deals-grid" role="list">
        {#each data.deals as deal (deal.id)}
          <li><DealCard {deal} showGame linkGame={data.gamesEnabled} source={data.store ? "store" : "hub"} /></li>
        {/each}
      </ul>
    {:else if data.freeOnly && !data.budget?.invalid}
      <p>There are no verified free {data.budget?.value ? "USD " : ""}{data.store ? `${data.store} ` : ""}offers right now. <a href={dealsHref(data.storeSlug, false)}>Show all prices</a>.</p>
    {:else if data.budget?.value}
      <p>No verified USD deals at or below ${data.budget.value} are available right now.</p>
    {:else if !data.budget?.invalid}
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

  .budget-form { margin-block: 1rem; }
  .budget-form label { display: block; margin-block-end: 0.25rem; font-weight: 600; }
  .budget-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 1rem; }
  .budget-controls input {
    box-sizing: border-box;
    inline-size: 7rem;
    max-inline-size: 100%;
    padding-inline: 0.75rem;
    border: 1px solid var(--color-lobby-line);
    border-radius: 0.25rem;
    background: var(--color-lobby-raised);
    color: var(--color-lobby-ink);
    font: inherit;
    font-size: max(1rem, 1em);
  }
  .budget-controls input[aria-invalid="true"] { border-color: var(--color-danger); }
  .budget-controls input, .budget-controls button, .budget-controls a { min-block-size: 3rem; }
  .budget-controls a { display: inline-flex; align-items: center; }
  .budget-form p { margin-block: 0.25rem 0; }
</style>
