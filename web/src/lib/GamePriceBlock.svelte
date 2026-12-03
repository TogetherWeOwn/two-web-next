<script lang="ts">
import type { GamePriceBlock } from "../../../src/games/price-block";

let { block }: { block: GamePriceBlock } = $props();

const lowRows = $derived([
  ["Historical low", block.lows.allTime],
  ["12-month low", block.lows.months12],
  ["3-month low", block.lows.months3],
] as const);
</script>

<section class="price-block" aria-labelledby="game-prices">
  <h2 id="game-prices">Prices</h2>
  <ul role="list">
    {#each block.offers as offer (offer.href)}
      <li>
        <a href={offer.href}>{offer.store}</a>
        {#if offer.price}
          <strong>{offer.price}</strong>
          {#if offer.regular}<s>{offer.regular}</s> <span>−{offer.discountPercent}%</span>{/if}
        {:else}
          <span class="muted">{offer.statusText}</span>
        {/if}
        {#if offer.changedRecently}<span class="flag">Price change detected</span>{/if}
        {#if offer.endsIn}<span class="muted">Offer ends <time datetime={offer.endsAt}>{offer.endsIn}</time></span>{/if}
      </li>
    {/each}
  </ul>
  {#if block.subscriptions.length}
    <p>Included with {block.subscriptions.join(", ")}</p>
  {/if}
  <dl>
    {#each lowRows as [label, low] (label)}
      {#if low}
        <div>
          <dt>{label}</dt>
          <dd>{low.price} at {low.store}, {low.sinceExact ? "since" : "on or before"} <time datetime={low.since}>{low.since}</time></dd>
        </div>
      {/if}
    {/each}
  </dl>
  {#if block.chart}
    <figure>
      <svg viewBox="0 0 300 80" preserveAspectRatio="none" role="img" aria-labelledby="price-chart-caption">
        <path d={block.chart.path} />
      </svg>
      <figcaption id="price-chart-caption">
        Price history at {block.chart.store} since {block.chart.from}: {block.chart.changes} changes, from {block.chart.low} to {block.chart.high}.
      </figcaption>
    </figure>
  {/if}
  <p class="muted">Official store prices for region {block.region.toUpperCase()}. Checked prices can change at any time.</p>
</section>

<style>
  .price-block {
    border: 1px solid var(--color-lobby-line);
    border-radius: 0.75rem;
    background: var(--color-lobby-raised);
    padding: 1rem;
    overflow-wrap: anywhere;
  }
  h2, p, dl, figure, ul { margin: 0 0 0.75rem; }
  ul { display: grid; gap: 0.5rem; list-style: none; padding: 0; }
  li, dl div { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0.25rem 0.75rem; }
  strong { font-size: 1.25rem; }
  dt { font-weight: 700; }
  dd { margin: 0; }
  time { white-space: nowrap; }
  .muted, figcaption { color: var(--color-lobby-muted); font-size: 0.875rem; }
  .flag { border: 1px solid currentColor; border-radius: 999px; padding-inline: 0.5rem; font-size: 0.875rem; }
  svg { display: block; width: 100%; height: 5rem; overflow: visible; }
  path { fill: none; stroke: currentColor; stroke-width: 2; vector-effect: non-scaling-stroke; }
</style>
