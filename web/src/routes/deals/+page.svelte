<script lang="ts">
import AffiliateDisclosure from "#lib/AffiliateDisclosure.svelte";
import DealCard from "#lib/DealCard.svelte";
import IgdbAttribution from "#lib/IgdbAttribution.svelte";
import JsonLd from "#lib/JsonLd.svelte";
import EmberShell from "#lib/EmberShell.svelte";
import { DEALS_BUDGET_PATTERN } from "../../../../src/games/deals-budget";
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

const unfiltered = $derived(
  !data.directory && !data.store && !price && !data.budget?.value && !data.budget?.invalid,
);
const filtered = $derived(typeof data.filterFresh === "number");
const filterIsland = $derived(
  `<script src="/islands/deals-filter.js" data-fresh="${data.filterFresh}" defer></` + "script>",
);
</script>

<svelte:head>
  {#if unfiltered && !filtered}
    <link rel="alternate" type="text/markdown" title="Markdown version" href={DEALS_MARKDOWN_PATH} />
  {:else if filtered}
    {#if unfiltered}<link rel="alternate" type="text/markdown" title="Markdown version" href={DEALS_MARKDOWN_PATH} />{/if}
    {@html filterIsland}
  {/if}
</svelte:head>

{#if data.directory}
  <EmberShell title={data.directory.page === 1 ? "Games" : `Games · Page ${data.directory.page}`} canonical={data.canonical} theme="schedule" scheduleStyles={false}
    description="Browse games in the Together We Own catalog for game details, supported platforms, and verified store offers.">
    <h1>Games</h1>
    <p><a href="/deals">Browse game deals</a></p>
    {#if data.directory.games.length}
      <ul class="chips wrap-anywhere" role="list">
        {#each data.directory.games as game (game.slug)}
          <li><a href={`/games/${game.slug}`}>{game.name}</a></li>
        {/each}
      </ul>
      {#if data.directory.page > 1 || data.directory.hasNext}
        <nav class="pages" aria-label="Game catalog pages">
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
  </EmberShell>
{:else}
  {#if data.jsonLd}<JsonLd testid="catalog-jsonld" json={data.jsonLd} />{/if}
  <EmberShell title={data.store ? `${data.store} game deals` : "Game deals"} canonical={data.canonical} theme="schedule" scheduleStyles={false} activeNav="deals"
    description={data.store
      ? `Current ${data.store} game deals and free games, with the lowest price Together We Own has recorded for each. Check the offer before you buy.`
      : "Compare game deals from verified stores, see the lowest price Together We Own has recorded, and check the current offer before you buy."}>
    <h1>{data.store ? `${data.store} game deals` : "Game deals"}</h1>
    {#if data.gamesBrowseHref}<p><a href={data.gamesBrowseHref}>Browse all games</a></p>{/if}
    <nav class="chips" aria-label="Deals by store">
      {#if data.store}<a href={dealsHref(null, price)}>All game deals</a>{/if}
      {#each data.stores as store (store.slug)}
        {#if store.slug !== data.storeSlug}<a href={dealsHref(store.slug, price)}>{store.name} deals</a>{/if}
      {/each}
    </nav>
    <search aria-label="Deals by price">
      <div class="segments price-filter">
        <a href={dealsHref(data.storeSlug, null)} aria-current={price || data.budget?.value || data.budget?.invalid ? undefined : "true"}>All prices</a>
        <a href={dealsHref(data.storeSlug, "free")} aria-current={price === "free" ? "true" : undefined}>Free only</a>
        <a href={dealsHref(data.storeSlug, "low")} aria-current={price === "low" ? "true" : undefined}>At recorded low</a>
      </div>
      {#if data.budget}
        <form method="get" action="/deals" class="budget-form">
          {#if price}<input type="hidden" name="price" value={price} />{/if}
          <label for="deals-price-max">Maximum price (USD)</label>
          <div class="budget-controls">
            <input id="deals-price-max" name="price_max" type="text" inputmode="decimal" autocomplete="off"
              pattern={DEALS_BUDGET_PATTERN} maxlength="7" value={data.budget.value}
              aria-invalid={data.budget.invalid ? "true" : undefined} aria-describedby="deals-budget-help" />
            <button type="submit" class="btn secondary">Apply filter</button>
            {#if data.budget.value || data.budget.invalid}<a href={dealsHref(null, price)}>Clear maximum price</a>{/if}
          </div>
          <p id="deals-budget-help" class="muted">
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
    {:else if price && !data.budget?.invalid}
      <p class="card">There are no verified {price === "free" ? "free" : "recorded-low"} {data.budget?.value ? "USD " : ""}{data.store ? `${data.store} ` : ""}offers{data.budget?.value ? ` at or below $${data.budget.value}` : ""} right now. <a href={dealsHref(data.storeSlug, null)}>Show all prices</a>.</p>
    {:else if data.budget?.value}
      <p class="card">No verified USD deals at or below ${data.budget.value} are available right now.</p>
    {:else if !data.budget?.invalid}
      <p class="card">There are no verified {data.store ? `${data.store} ` : ""}deals available right now.</p>
    {/if}
    <p><a class="btn" href="/join?source=seo_deals">Join TWO Discord</a></p>
    <IgdbAttribution />
    {#snippet footerCredit()}<IgdbAttribution />{/snippet}
  </EmberShell>
{/if}

<style>
  .deals-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 16rem), 1fr));
    gap: 1rem;
    list-style: none;
    margin: 1.25rem 0;
    padding: 0;
  }
  .pages { display: flex; flex-wrap: wrap; gap: 1rem; margin-block: 1.25rem; }
  .budget-form { margin-block: 1rem 1.25rem; }
  .budget-form label { display: block; margin-block-end: 6px; }
  .budget-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 1rem; }
  .budget-controls input { inline-size: 7rem; }
  .budget-controls input[aria-invalid="true"] { border-color: var(--danger); }
  .budget-form p { margin-block: 6px 0; }
</style>
