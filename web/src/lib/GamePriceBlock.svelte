<script lang="ts">
import type { CatalogDeal } from "../../../src/games/catalog";
import { dealSteamId } from "../../../src/games/offer-selection";
import type { GamePriceBlock } from "../../../src/games/price-block";

let { block, deals = [] }: { block: GamePriceBlock | null; deals?: CatalogDeal[] } = $props();

const lowRows = $derived([
  ["Historical low", block?.lows.allTime],
  ["12-month low", block?.lows.months12],
  ["3-month low", block?.lows.months3],
] as const);
const offers = $derived(block?.offers ?? []);
const fallback = $derived(
  deals.filter(
    (deal) =>
      !offers.some(
        (offer) =>
          offer.price &&
          offer.store.toLowerCase() === deal.store.toLowerCase() &&
          offer.currency === deal.currency &&
          dealSteamId(offer) === dealSteamId(deal),
      ),
  ),
);
const hasLows = $derived(
  lowRows.some(([, low]) => low) || fallback.some((deal) => deal.historicalLow),
);
const checkedTime = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});
</script>

<section class="price-block card" aria-labelledby="game-prices">
  <h2 id="game-prices">Official store offers</h2>
  <table aria-labelledby="game-prices">
    <thead><tr><th scope="col">Store</th><th scope="col">Price</th></tr></thead>
    <tbody>
      {#each offers as offer (offer.href)}
        <tr>
          <th scope="row"><a href={offer.href}>View on {offer.store}</a></th>
          <td>
            {#if offer.price}
              <strong>{offer.price}</strong>
              {#if offer.regular}<s>{offer.regular}</s> <span>−{offer.discountPercent}%</span>{/if}
            {:else}
              <span class="muted">{offer.statusText}</span>
            {/if}
            {#if offer.changedRecently}<span class="muted">Price change detected</span>{/if}
            {#if offer.endsIn}<span class="muted">Offer ends <time datetime={offer.endsAt}>{offer.endsIn}</time></span>{/if}
          </td>
        </tr>
      {/each}
      {#each fallback as deal (deal.id)}
        <tr>
          <th scope="row">
            <a href={deal.sponsored ? `/deals?out=${deal.id}&source=game` : deal.href} rel={deal.sponsored ? "sponsored nofollow noreferrer noopener" : "noopener"}>View on {deal.store}<span class="sr-only"> for {deal.game}</span></a>
          </th>
          <td>
            <strong>{deal.price}</strong>
            <span class="muted">Checked <time datetime={deal.observedAt}>{checkedTime.format(new Date(deal.observedAt))} UTC</time></span>
          </td>
        </tr>
      {/each}
    </tbody>
  </table>
  {#if block?.subscriptions.length}
    <p>Included with {block.subscriptions.join(", ")}</p>
  {/if}
  <p class="muted">{block ? `Region ${block.region.toUpperCase()}. ` : ""}Verify the current price at the store.</p>
</section>

{#if block?.chart || hasLows}
  <section class="price-block card" aria-labelledby="game-price-history">
    <h2 id="game-price-history">Price history</h2>
    {#if hasLows}
      <dl class="fact-list">
        {#each lowRows as [label, low] (label)}
          {#if low}
            <div>
              <dt>{label}</dt>
              <dd>{low.price} at {low.store}, {low.sinceExact ? "since" : "on or before"} <time datetime={low.since}>{low.since}</time></dd>
            </div>
          {/if}
        {/each}
        {#each fallback as deal (deal.id)}
          {#if deal.historicalLow}
            <div>
              <dt>{deal.store} recorded low</dt>
              <dd>{deal.historicalLow}{deal.isHistoricalLow ? " · Current price" : ""}</dd>
            </div>
          {/if}
        {/each}
      </dl>
    {/if}
    {#if block?.chart}
      <figure>
        <svg viewBox="0 0 300 80" preserveAspectRatio="none" role="img" aria-labelledby="price-chart-caption">
          <path d={block.chart.path} stroke-linecap="round" />
        </svg>
        <figcaption id="price-chart-caption">
          Recent {block.region.toUpperCase()} price history at {block.chart.store}. {block.chart.steps}.
        </figcaption>
      </figure>
    {/if}
  </section>
{/if}

<style>
  .price-block { margin-block-end: 1rem; overflow-wrap: anywhere; }
  #game-prices { scroll-margin-block-start: 6rem; }
  p, dl, figure, table { margin: 0 0 0.75rem; }
  p:last-child, dl:last-child, figure:last-child { margin-block-end: 0; }
  table { border: 0; background: none; }
  th, td { padding: 0.7rem 0; border-width: 0 0 1px; vertical-align: top; }
  tbody th { font-weight: var(--font-weight-medium); }
  :is(th, td):last-child { text-align: end; }
  td .muted { display: block; }
  strong { font-size: 1.125rem; }
  figcaption { color: var(--t3); font-size: var(--text-small); }
  svg { display: block; width: 100%; height: 5rem; overflow: visible; }
  path { fill: none; stroke: var(--ember); stroke-width: 2; vector-effect: non-scaling-stroke; }
</style>
