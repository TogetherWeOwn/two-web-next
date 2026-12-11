<script lang="ts">
import IgdbAttribution from "#lib/IgdbAttribution.svelte";
import JsonLd from "#lib/JsonLd.svelte";
import Shell from "#lib/Shell.svelte";
import GamesFilterForm from "#lib/GamesFilterForm.svelte";
import Tag from "#lib/Tag.svelte";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();

const count = new Intl.NumberFormat("en");
const releaseDate = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });
// Catalog release dates are YYYY-MM-DD, so they can be compared as calendar dates.
const todayUtc = new Date(Date.now()).toISOString().slice(0, 10);
const usd = new Intl.NumberFormat("en", {
  style: "currency",
  currency: "USD",
  currencyDisplay: "code",
});
</script>

{#if data.collection}<JsonLd testid="catalog-jsonld" json={data.collection.jsonLd} />{/if}
<Shell title={data.collection?.title ?? (data.page > 1 ? `Games · page ${data.page}` : "Games")} canonical={data.canonical}
  theme="schedule" scheduleStyles={false} mainClass="games-page"
  description={data.collection?.description ?? "Browse games on Together We Own with genres, platforms, release dates and how many members own or play each one."}>
  {#snippet footerCredit()}<IgdbAttribution />{/snippet}
  <h1>{data.collection?.title ?? "Games"}</h1>
  {#if data.collection}<p>{data.collection.description}</p>{/if}
  {#if data.titleSearch}
    {@const search = data.titleSearch}
    <search class="title-search" aria-label="Game titles">
      <form method="get" action="/games">
        {#each search.hidden as [name, value], i (i)}<input type="hidden" {name} {value} />{/each}
        <label for="game-title-search">Search by title</label>
        <div class="search-controls">
          <input id="game-title-search" name="q" type="search" value={search.value} maxlength={search.maxLength} />
          <button type="submit" class="btn">Search</button>
        </div>
        {#if search.value && !data.games.length && !data.clearSubscriptionHref}<p>No games match your search.</p>{/if}
        {#if search.clearHref}<a href={search.clearHref}>Clear search</a>{/if}
      </form>
    </search>
  {/if}
  <nav class="sorts" aria-label="Sort games">
    {#if data.filters}<span class="label">Sort by</span>{/if}
    {#each data.sorts as item (item.value)}
      <a href={item.href} aria-current={item.current ? "true" : undefined}>{item.label}</a>
    {/each}
  </nav>
  {#if data.filters}
    {@const f = data.filters}
    <nav class="sorts" aria-label="Game collections">
      <span class="label">Collections</span>
      {#each f.presets as item (item.value)}
        <a href={item.href} aria-current={item.current ? "true" : undefined}>{item.label}</a>
      {/each}
    </nav>
    <search><GamesFilterForm form={f} /></search>
  {/if}
  {#if data.games.length}
    <ul class="games" role="list">
      {#each data.games as game (game.slug)}
        <li>
          <article class="game-card">
            {#if game.coverUrl}
              <picture>
                <!-- Cap the compact source at 448px even when the default font is larger. -->
                <source media="(max-width: 448px) and (max-width: 28rem) and (max-resolution: 1dppx)"
                  srcset={game.coverUrl.replace("/t_cover_big/", "/t_cover_small_2x/")} />
                <img src={game.coverUrl} alt="" width="264" height="374" loading="lazy" referrerpolicy="no-referrer" />
              </picture>
            {:else}
              <div class="cover" aria-hidden="true"></div>
            {/if}
            <h2><a href={`/games/${game.slug}`}>{game.name}</a></h2>
            {#if game.releaseDate}
              <p class="meta">{game.releaseDate > todayUtc ? "Upcoming" : "Released"} <time datetime={game.releaseDate}>{releaseDate.format(new Date(game.releaseDate))}</time></p>
            {/if}
            {#if game.genres.length}<p class="meta">{game.genres.slice(0, 3).join(", ")}</p>{/if}
            {#if game.platforms.length}<p class="meta">{game.platforms.slice(0, 3).join(", ")}</p>{/if}
            {#if "rank" in game && game.rank}
              <p class="badges"><Tag variant="ok">{data.rank?.label} · {game.rank}</Tag></p>
            {/if}
            {#if game.community?.owned || game.community?.played_this_month}
              <p class="badges">
                {#if game.community.owned}<Tag variant="echo">{count.format(game.community.owned)}+ members own</Tag>{/if}
                {#if game.community.played_this_month}<Tag variant="ok">{count.format(game.community.played_this_month)}+ played this month</Tag>{/if}
              </p>
            {/if}
            {#if game.priceUsdCents !== null}
              <p class="price"><a href={`/games/${game.slug}#game-deals`}>From {usd.format(game.priceUsdCents / 100)}<span class="sr-only"> · Compare store offers for {game.name}</span></a></p>
            {/if}
          </article>
        </li>
      {/each}
    </ul>
  {:else if data.clearSubscriptionHref}
    <p>Subscription results are temporarily unavailable. Try again or <a href={data.clearSubscriptionHref}>clear subscription filters</a>.</p>
  {:else if !data.titleSearch?.value}
    <p>{data.filters?.active ? "No games match these filters." : "No games are listed yet."}</p>
  {/if}
  {#if data.prevHref || data.nextHref}
    <nav class="pages" aria-label="Game pages">
      {#if data.prevHref}<a href={data.prevHref} rel="prev">Previous page</a>{/if}
      <span>Page {data.page}</span>
      {#if data.nextHref}<a href={data.nextHref} rel="next">Next page</a>{/if}
    </nav>
  {/if}
  <p>Community counts are rounded down to the nearest 5 and appear only from 10 member accounts.</p>
  {#if data.rank}
    {#if data.rank.scope === "global"}
      <p>{data.rank.label}: {data.rank.detail}. Source: <a href={data.rank.url} rel="noreferrer">{data.rank.source}</a>. Global ranks use worldwide public sources only, never member data.</p>
    {:else}
      <p>{data.rank.label} ranks games by {data.rank.source}. Community ranks count member accounts, skip opted-out accounts and show only as Top 100, 250, 500 or 1,000.</p>
    {/if}
  {/if}
  <IgdbAttribution />
</Shell>

<style>
  h1 {
    font-size: min(11.25vw, clamp(3rem, 7vw, 5rem));
    margin: 0.5rem 0 1rem;
  }
  /* Include Clear filters, which is rendered by GamesFilterForm. */
  :global(.games-page a:not(.btn)) {
    min-height: 44px;
    display: inline-flex;
    align-items: center;
  }
  .title-search { margin-block: 1rem; }
  .title-search form { display: grid; gap: 0.375rem; max-inline-size: 26rem; }
  .title-search label { font-weight: 700; }
  .title-search a { justify-self: start; }
  .search-controls { display: flex; gap: 0.5rem; }
  .search-controls input {
    flex: 1;
    min-inline-size: 0;
    min-block-size: 2.75rem;
    padding: 0.5rem 0.75rem;
    border: 1px solid var(--t3);
    border-radius: var(--radius-s);
    background: var(--g0);
    color: var(--t1);
    font: inherit;
  }
  .sorts, .pages { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 1rem; margin-block: 1rem; }
  .sorts a[aria-current="true"] { color: var(--t1); font-weight: 700; text-decoration: underline 2px var(--ember); }
  .sorts a:active { text-decoration-style: double; }
  .label { color: var(--t2); font-size: 0.875rem; }
  .games {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 12rem), 1fr));
    gap: 1rem;
    list-style: none;
    padding: 0;
  }
  .game-card {
    height: 100%;
    border: 1px solid var(--border);
    border-radius: 0.75rem;
    background: var(--g2) var(--ember-panel);
    padding: 0.75rem;
  }
  img, .cover {
    display: block;
    width: 100%;
    height: auto;
    aspect-ratio: 264 / 374;
    object-fit: cover;
    border-radius: 0.5rem;
    margin-block-end: 0.75rem;
  }
  .cover { border: 1px dashed var(--border); }
  h2 { font-size: 1.05rem; line-height: 1.2; overflow-wrap: anywhere; margin: 0 0 0.5rem; }
  p { margin: 0 0 0.375rem; }
  .meta { color: var(--color-lobby-muted); font-size: 0.875rem; }
  .price { font-size: 0.875rem; }
  .badges { display: flex; flex-wrap: wrap; gap: 0.375rem; margin-block: 0.5rem; }
  .badges :global(.tag) { max-width: 100%; white-space: normal; line-height: 1.2; }
  @media (max-width: 35rem) {
    .games { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
</style>
