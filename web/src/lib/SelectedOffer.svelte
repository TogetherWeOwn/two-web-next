<script lang="ts">
import JoinNotice from "./JoinNotice.svelte";
import type { SelectedOffer } from "../../../src/games/offer-selection";

let { name, slug, offer }: { name: string; slug: string; offer: SelectedOffer | null } = $props();

const checkedTime = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});
const priceText = $derived(
  !offer
    ? "Price unavailable"
    : offer.state === "free"
      ? "Free now"
      : offer.state === "priced"
        ? offer.price
        : offer.state === "missing"
          ? "Unavailable"
          : offer.state === "expired"
            ? "No current price. The last offer has expired."
            : `This store offer is not listed for ${name}.`,
);
const current = $derived(offer?.state === "free" || offer?.state === "priced");
</script>

<section class="selected-offer" aria-labelledby="selected-offer">
  <h2 id="selected-offer">Selected offer</h2>
  {#if offer}
    <dl>
      <div><dt>Edition</dt><dd>{offer.edition ?? "Not specified"}</dd></div>
      <div><dt>Platform</dt><dd>{offer.platform ?? "Not specified"}</dd></div>
      <div><dt>Store</dt><dd>{offer.store.charAt(0).toUpperCase() + offer.store.slice(1)} · {offer.region.toUpperCase()}</dd></div>
      <div><dt>Price</dt><dd data-state={offer.state}>{priceText}</dd></div>
    </dl>
    {#if current && offer.checkedAt}
      <p class="muted">Checked <time datetime={offer.checkedAt}>{checkedTime.format(new Date(offer.checkedAt))} UTC</time>. Verify the current price at the store.</p>
    {/if}
  {:else}
    <p>{priceText}</p>
  {/if}
  <JoinNotice />
  <p>Find players for {name}: <a href={`/join?source=seo_game_${slug}`}>Join TWO Discord</a></p>
</section>

<style>
  .selected-offer {
    border: 1px solid var(--color-lobby-line);
    border-radius: 0.75rem;
    background: var(--color-lobby-raised);
    padding: 1rem;
    overflow-wrap: anywhere;
    margin-block-end: 1rem;
  }
  h2, p, dl { margin: 0 0 0.75rem; }
  p:last-child { margin-block-end: 0; }
  dl div { display: flex; flex-wrap: wrap; gap: 0 0.5rem; }
  dt { font-weight: 600; }
  dd { margin: 0; }
</style>
