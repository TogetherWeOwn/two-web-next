<script lang="ts">
import type { CatalogDeal } from "../../../src/games/catalog";
import { dealGameHref } from "../../../src/games/offer-selection";

let {
  deal,
  showGame = false,
  linkGame = false,
  source = showGame ? "hub" : "game",
}: {
  deal: CatalogDeal;
  showGame?: boolean;
  linkGame?: boolean;
  source?: "hub" | "game" | "store";
} = $props();

const checkedTime = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});
</script>

<article class="deal-card card">
  {#if showGame && deal.coverUrl}
    {@const cover = deal.coverUrl.replace("/t_cover_big/", "/t_cover_small/")}
    {@const retinaCover = deal.coverUrl.replace("/t_cover_big/", "/t_cover_small_2x/")}
    <img src={cover} srcset={`${cover} 1x, ${retinaCover} 2x`} alt="" width="264" height="374" loading="lazy" referrerpolicy="no-referrer" />
  {/if}
  {#if showGame}
    <h2 class="deal-title">
      {#if linkGame}<a href={dealGameHref(deal)}>{deal.game}</a>{:else}{deal.game}{/if}
    </h2>
    <p>{deal.store}</p>
  {:else}
    <h3>{deal.store}</h3>
  {/if}
  <p class="price">
    {deal.price}
    {#if deal.regularPrice && deal.percentOff}
      <s class="regular"><span class="sr-only">Regular price </span>{deal.regularPrice}</s>
      <span class="off">−{deal.percentOff}%<span class="sr-only"> off</span></span>
    {/if}
  </p>
  {#if deal.historicalLow}
    <p>{deal.isHistoricalLow ? "At its recorded low" : `Recorded low: ${deal.historicalLow}`}</p>
  {/if}
  <div class="deal-actions">
    <a class="btn" href={deal.sponsored ? `/deals?out=${deal.id}&source=${source}` : deal.href} rel={deal.sponsored ? "sponsored nofollow noreferrer noopener" : "noopener"}>View on {deal.store}<span class="sr-only"> for {deal.game}</span></a>
    <p>Price checked <time datetime={deal.observedAt}>{checkedTime.format(new Date(deal.observedAt))} UTC</time>. Verify the current price at the store.</p>
  </div>
</article>

<style>
  .deal-card {
    display: flex;
    flex-direction: column;
    box-sizing: border-box;
    height: 100%;
    background-color: var(--two-color-bg-surface);
    overflow-wrap: anywhere;
  }
  img {
    display: block;
    width: 5rem;
    height: auto;
    aspect-ratio: 264 / 374;
    object-fit: contain;
    border-radius: var(--radius-s);
    margin-block-end: 0.75rem;
  }
  h2, h3, p { margin: 0 0 0.375rem; }
  .deal-title { font-size: 1.125rem; letter-spacing: -0.01em; }
  .deal-title a { color: inherit; }
  p { color: var(--t3); font-size: var(--text-small); }
  .deal-card .price { color: var(--t1); font-size: 1.375rem; font-weight: var(--font-weight-semibold); }
  .regular { color: var(--t3); font-size: var(--text-small); font-weight: var(--font-weight-regular); }
  .off { color: var(--ok); font: var(--text-label) / 1 var(--font-data); }
  .deal-actions { margin-block-start: auto; padding-block-start: 0.75rem; }
  .deal-actions .btn { min-height: 44px; padding: 0 16px; font-size: var(--text-small); }
  .deal-actions p { margin-block: 0.625rem 0; }
</style>
