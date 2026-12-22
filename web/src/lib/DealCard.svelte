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

<article class="deal-card">
  {#if showGame && deal.coverUrl}
    {@const cover = deal.coverUrl.replace("/t_cover_big/", "/t_cover_small/")}
    {@const retinaCover = deal.coverUrl.replace("/t_cover_big/", "/t_cover_small_2x/")}
    <img src={cover} srcset={`${cover} 1x, ${retinaCover} 2x`} alt="" width="264" height="374" loading="lazy" referrerpolicy="no-referrer" />
  {/if}
  {#if showGame}
    <h2>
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
    border: 1px solid var(--color-lobby-line);
    border-radius: var(--radius-m);
    background: var(--color-lobby-raised);
    padding: 1rem;
    overflow-wrap: anywhere;
    container-type: inline-size;
  }

  /* Zoomed cards narrower than this keep the full title size. */
  @container (inline-size >= 13.75rem) {
    .deal-card h2 {
      font-size: min(clamp(1.6rem, 3vw, 2.7rem), 10cqi);
    }
  }

  img {
    display: block;
    width: 5rem;
    height: auto;
    aspect-ratio: 264 / 374;
    object-fit: contain;
    border-radius: 0.25rem;
    margin-block-end: 0.75rem;
  }

  h2, h3, p {
    margin: 0 0 0.5rem;
  }

  .price {
    color: var(--color-lobby-ink);
    font-size: 1.25rem;
    font-weight: 700;
  }

  .regular {
    color: var(--color-lobby-muted);
    font-size: 0.875rem;
    font-weight: 400;
  }

  .off {
    font-size: 0.875rem;
  }

  .deal-actions {
    margin-block-start: 0.75rem;
  }

  .deal-actions .btn {
    box-sizing: border-box;
    min-height: 44px;
    padding: var(--space-2) var(--space-3);
    font-size: var(--text-ui);
    text-transform: none;
  }

  .deal-actions p {
    color: var(--color-lobby-muted);
    font-size: 0.875rem;
    margin-block: 0.5rem 0;
  }
</style>
