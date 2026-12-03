<script lang="ts">
import AffiliateDisclosure from "#lib/AffiliateDisclosure.svelte";
import DealCard from "#lib/DealCard.svelte";
import GamePriceBlock from "#lib/GamePriceBlock.svelte";
import JsonLd from "#lib/JsonLd.svelte";
import Shell from "#lib/Shell.svelte";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
</script>

<JsonLd testid="catalog-jsonld" json={data.jsonLd} />
<Shell title={data.name} canonical={data.canonical} theme="schedule" mainClass="events-page"
  description={data.summary ? `${data.name} · ${data.summary.replace(/\s+/g, " ")}`.slice(0, 155) : `Find verified store offers and game details for ${data.name} on Together We Own.`}>
  {#if data.dealsEnabled}<p><a href="/deals?view=games">Browse all games</a></p>{/if}
  <h1 class="wrap-anywhere">{data.name}</h1>
  {#if data.hasAffiliateLinks}<AffiliateDisclosure />{/if}
  <div class="game-details">
    {#if data.coverUrl}
      <img src={data.coverUrl} alt="" width="264" height="374" fetchpriority="high" referrerpolicy="no-referrer" />
    {/if}
    <div>
      {#if data.summary}<p class="wrap-anywhere">{data.summary}</p>{/if}
      {#if data.platforms.length}<p><strong>Platforms</strong> {data.platforms.join(", ")}</p>{/if}
      {#if data.genres.length}<p><strong>Genres</strong> {data.genres.join(", ")}</p>{/if}
    </div>
  </div>
  {#if data.prices}<GamePriceBlock block={data.prices} />{/if}
  {#if data.dealsEnabled}
    <section aria-labelledby="game-deals">
      <h2 id="game-deals">Store offers</h2>
      {#if data.deals.length}
        <ul class="offers" role="list">
          {#each data.deals as deal (deal.id)}
            <li><DealCard {deal} /></li>
          {/each}
        </ul>
      {:else}
        <p>There are no verified offers for this game right now.</p>
      {/if}
      <p><a href="/deals">Browse all game deals</a></p>
    </section>
  {/if}
  {#if data.related.length}
    <section aria-labelledby="related-games">
      <h2 id="related-games">Similar games</h2>
      <ul class="wrap-anywhere">
        {#each data.related as game (game.slug)}
          <li><a href={`/games/${game.slug}`}>{game.name}</a></li>
        {/each}
      </ul>
    </section>
  {/if}
  <p>Game data from <a href="https://www.igdb.com/">IGDB.com</a>.</p>
  <p><a href={`/join?source=seo_game_${data.slug}`}>Join TWO Discord</a></p>
</Shell>

<style>
  .game-details:has(> img) {
    display: grid;
    grid-template-columns: minmax(0, 9rem) minmax(0, 1fr);
    gap: 1rem;
  }

  img {
    width: 100%;
    max-width: 9rem;
    height: auto;
    border-radius: 0.5rem;
  }

  .offers {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr));
    gap: 1rem;
    list-style: none;
    padding: 0;
  }

  @media (max-width: 35rem) {
    .game-details:has(> img) { grid-template-columns: minmax(0, 5rem) minmax(0, 1fr); }
  }
</style>
