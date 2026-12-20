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

type Price = "free" | "low" | null;

const price = $derived<Price>(data.freeOnly ? "free" : data.lowOnly ? "low" : null);
const dealsFilterIsland = '<script src="/islands/deals-filter.js" defer></' + "script>";

function dealsHref(store: string | null, price: Price) {
  const params = new URLSearchParams();
  if (store) params.set("store", store);
  if (price) params.set("price", price);
  return params.size ? `/deals?${params}` : "/deals";
}
</script>

<svelte:head>
  {#if !data.directory && !data.store && !price && !data.budget?.value && !data.budget?.invalid}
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
    <div
      data-island="deals-filter"
      data-games-enabled={data.gamesEnabled ? "1" : "0"}
      data-stores={JSON.stringify(data.stores)}
      data-load-error="Could not update deals right now. Try again."
    >
      <h1 class="deals-heading" data-deals-heading>{data.store ? `${data.store} game deals` : "Game deals"}</h1>
      {#if data.gamesBrowseHref}<p><a href={data.gamesBrowseHref}>Browse all games</a></p>{/if}
      <nav aria-label="Deals by store" data-deals-stores>
        {#if data.store}<a href={dealsHref(null, price)}>All game deals</a>{/if}
        {#each data.stores as store (store.slug)}
          {#if store.slug !== data.storeSlug}<a href={dealsHref(store.slug, price)}>{store.name} deals</a>{/if}
        {/each}
      </nav>
      <search aria-label="Deals by price">
        <div class="price-filter" data-deals-price>
          <a href={dealsHref(data.storeSlug, null)} aria-current={price || data.budget?.value || data.budget?.invalid ? undefined : "true"}>All prices</a>
          <a href={dealsHref(data.storeSlug, "free")} aria-current={price === "free" ? "true" : undefined}>Free only</a>
          <a href={dealsHref(data.storeSlug, "low")} aria-current={price === "low" ? "true" : undefined}>At recorded low</a>
        </div>
        <div data-deals-budget>
          {#if data.budget}
            <form method="get" action="/deals" class="budget-form">
              {#if price}<input type="hidden" name="price" value={price} />{/if}
              <label for="deals-price-max">Maximum price (USD)</label>
              <div class="budget-controls">
                <input id="deals-price-max" name="price_max" type="text" inputmode="decimal" autocomplete="off"
                  pattern={DEALS_BUDGET_PATTERN} maxlength="7" value={data.budget.value}
                  aria-invalid={data.budget.invalid ? "true" : undefined} aria-describedby="deals-budget-help" />
                <button type="submit" class="btn">Apply filter</button>
                {#if data.budget.value || data.budget.invalid}<a href={dealsHref(null, price)}>Clear maximum price</a>{/if}
              </div>
              <p id="deals-budget-help">
                {#if data.budget.invalid}Enter one amount from $0 to $1,000 with up to two decimal places.{:else}Up to $1,000 with two decimal places. Use 0 for free offers.{/if}
              </p>
            </form>
          {/if}
        </div>
      </search>
      <p class="sr-only" role="status" aria-live="polite" data-deals-status></p>
      <div data-deals-results>
        {#if data.deals.length}
          {#if data.hasAffiliateLinks}<AffiliateDisclosure />{/if}
          <ul class="deals-grid" role="list">
            {#each data.deals as deal (deal.id)}
              <li
                data-deal-id={deal.id}
                data-deal-low={deal.isHistoricalLow ? "1" : "0"}
                data-deal-until={deal.validUntil}
                data-deal-sponsored={deal.sponsored ? "1" : "0"}
              ><DealCard {deal} showGame linkGame={data.gamesEnabled} source={data.store ? "store" : "hub"} /></li>
            {/each}
          </ul>
        {:else if price && !data.budget?.invalid}
          <p>There are no verified {price === "free" ? "free" : "recorded-low"} {data.budget?.value ? "USD " : ""}{data.store ? `${data.store} ` : ""}offers{data.budget?.value ? ` at or below $${data.budget.value}` : ""} right now. <a href={dealsHref(data.storeSlug, null)}>Show all prices</a>.</p>
        {:else if data.budget?.value}
          <p>No verified USD deals at or below ${data.budget.value} are available right now.</p>
        {:else if !data.budget?.invalid}
          <p>There are no verified {data.store ? `${data.store} ` : ""}deals available right now.</p>
        {/if}
      </div>
    </div>
    <p><a href="/join?source=seo_deals">Join TWO Discord</a></p>
    <IgdbAttribution />
    {@html dealsFilterIsland}
    {#snippet footerCredit()}<IgdbAttribution />{/snippet}
  </Shell>
{/if}

<style>
  .deals-heading {
    font-size: min(11.25vw, clamp(3rem, 7vw, 5rem));
    margin: 0.5rem 0 1rem;
  }

  :global(.deals-page a:not(.btn)) {
    min-height: 44px;
    display: inline-flex;
    align-items: center;
  }

  :global(.deals-page .deals-grid) {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr));
    gap: 1rem;
    list-style: none;
    padding: 0;
  }

  :global(.deals-page .deals-grid > li:nth-child(n + 9)) {
    content-visibility: auto;
    contain-intrinsic-size: auto none auto 280px;
  }

  :global(.deals-page .affiliate-disclosure) {
    background: var(--color-lobby-raised);
    border-inline-start: 0.25rem solid var(--color-lobby-accent);
    padding: 0.75rem 1rem;
  }

  :global(.deals-page .deal-card) {
    border: 1px solid var(--color-lobby-line);
    border-radius: var(--radius-m);
    background: var(--color-lobby-raised);
    padding: 1rem;
    overflow-wrap: anywhere;
  }

  :global(.deals-page .deal-card img) {
    display: block;
    width: 5rem;
    height: auto;
    aspect-ratio: 264 / 374;
    object-fit: contain;
    border-radius: 0.25rem;
    margin-block-end: 0.75rem;
  }

  :global(.deals-page .deal-card h2),
  :global(.deals-page .deal-card h3),
  :global(.deals-page .deal-card p) {
    margin: 0 0 0.5rem;
  }

  :global(.deals-page .deal-card .price) {
    color: var(--color-lobby-ink);
    font-size: 1.25rem;
    font-weight: 700;
  }

  :global(.deals-page .deal-card .regular) {
    color: var(--color-lobby-muted);
    font-size: 0.875rem;
    font-weight: 400;
  }

  :global(.deals-page .deal-card .off) {
    font-size: 0.875rem;
  }

  :global(.deals-page .deal-card .deal-actions) {
    margin-block-start: 0.75rem;
  }

  :global(.deals-page .deal-card .deal-actions .btn) {
    box-sizing: border-box;
    min-height: 44px;
    padding: var(--space-2) var(--space-3);
    font-size: var(--text-ui);
    text-transform: none;
  }

  :global(.deals-page .deal-card .deal-actions p) {
    color: var(--color-lobby-muted);
    font-size: 0.875rem;
    margin-block: 0.5rem 0;
  }

  :global(.deals-page nav[data-deals-stores]) {
    display: flex;
    flex-wrap: wrap;
    gap: 1rem;
  }

  :global(.deals-page .price-filter) {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-block: 0.75rem 1rem;
  }

  :global(.deals-page .price-filter a) {
    padding: 0.25rem 0.75rem;
    border: 1px solid var(--color-lobby-line);
    border-radius: 0.5rem;
  }

  :global(.deals-page .price-filter a[aria-current="true"]) {
    background: var(--color-lobby-raised);
    border-color: currentColor;
    font-weight: 700;
    text-decoration: none;
  }

  :global(.deals-page .budget-form) { margin-block: 1rem; }
  :global(.deals-page .budget-form label) { display: block; margin-block-end: 0.25rem; font-weight: 600; }
  :global(.deals-page .budget-controls) { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 1rem; }
  :global(.deals-page .budget-controls input) {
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
  :global(.deals-page .budget-controls input[aria-invalid="true"]) { border-color: var(--color-danger); }
  :global(.deals-page .budget-controls input),
  :global(.deals-page .budget-controls button),
  :global(.deals-page .budget-controls a) { min-block-size: 3rem; }
  :global(.deals-page .budget-controls a) { display: inline-flex; align-items: center; }
  :global(.deals-page .budget-form p) { margin-block: 0.25rem 0; }
</style>
