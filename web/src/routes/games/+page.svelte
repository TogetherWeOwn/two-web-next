<script lang="ts">
import GamesFilterForm from "#lib/GamesFilterForm.svelte";
import IgdbAttribution from "#lib/IgdbAttribution.svelte";
import JsonLd from "#lib/JsonLd.svelte";
import Shell from "#lib/Shell.svelte";
import Tag from "#lib/Tag.svelte";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();

const count = new Intl.NumberFormat("en");
const releaseDate = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });
const todayUtc = new Date(Date.now()).toISOString().slice(0, 10);
const usd = new Intl.NumberFormat("en", {
  style: "currency",
  currency: "USD",
  currencyDisplay: "code",
});
const searchIsland = '<script src="/islands/games-search.js" async></' + "script>";
type Discovery = NonNullable<PageProps["data"]["discovery"]>;
type PreviewCard = Discovery["upcoming"][number] | Discovery["best"][number];
const popular = $derived(data.games.filter((game) => game.community?.owned).slice(0, 4));
const searchingByTitle = $derived(Boolean(data.titleSearch?.value));
</script>

{#snippet shelf(title: string, cards: PreviewCard[], href?: string, featured = false)}
  {#if cards.length}
    <section class="shelf" class:featured>
      <header class="shelf-heading">
        <h2>{title}</h2>
        {#if href}<a {href}>Browse {title.toLowerCase()}</a>{/if}
      </header>
      <ul class="games" role="list">
        {#each cards as game (game.slug)}
          <li>
            <article class="game-card">
              {#if game.coverUrl}
                <img src={game.coverUrl} alt="" width="264" height="374" loading={featured ? "eager" : "lazy"} referrerpolicy="no-referrer" />
              {:else}
                <div class="cover" aria-hidden="true"></div>
              {/if}
              <div>
                <h3 class="card-title"><a href={`/games/${game.slug}`}>{game.name}</a></h3>
                {#if "price" in game}
                  <p class="meta">{game.store}</p>
                  <p>
                    <span class="sr-only">Regular price </span><del>{game.regularPrice}</del>
                    <span class="sr-only"> Now </span><strong>{game.free ? "Free" : game.price}</strong>
                  </p>
                  {#if game.recentLow}<p class="badges"><Tag variant="ok">Recent recorded low</Tag></p>{/if}
                {:else if game.releaseDate}
                  <p class="meta">{game.releaseDate > todayUtc ? "Upcoming" : "Released"} <time datetime={game.releaseDate}>{releaseDate.format(new Date(game.releaseDate))}</time></p>
                {/if}
              </div>
            </article>
          </li>
        {/each}
      </ul>
    </section>
  {/if}
{/snippet}

{#snippet catalogResults()}
  {#if data.games.length}
    <ul class="games" role="list">
      {#each data.games as game (game.slug)}
        <li>
          <article class="game-card">
            {#if game.coverUrl}
              <picture>
                <source media="(max-width: 448px) and (max-width: 28rem) and (max-resolution: 1dppx)"
                  srcset={game.coverUrl.replace("/t_cover_big/", "/t_cover_small_2x/")} />
                <img src={game.coverUrl} alt="" width="264" height="374" loading="lazy" referrerpolicy="no-referrer" />
              </picture>
            {:else}
              <div class="cover" aria-hidden="true"></div>
            {/if}
            <svelte:element this={data.discovery ? "h3" : "h2"} class="card-title"><a href={`/games/${game.slug}`}>{game.name}</a></svelte:element>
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
              <p class="price"><a href={`/games/${game.slug}#game-prices`}>From {usd.format(game.priceUsdCents / 100)}<span class="sr-only"> · Compare store offers for {game.name}</span></a></p>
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
{/snippet}

{#if data.collection}<JsonLd testid="catalog-jsonld" json={data.collection.jsonLd} />{/if}
<Shell title={data.collection?.title ?? (data.page > 1 ? `Games · page ${data.page}` : "Games")} canonical={data.canonical}
  theme="schedule" scheduleStyles={false} preloadFont={false} mainClass="games-page"
  description={data.collection?.description ?? "Browse games on Together We Own with genres, platforms, release dates and how many members own or play each one."}>
  {#snippet footerCredit()}<IgdbAttribution />{/snippet}
  <h1>{data.collection?.title ?? "Games"}</h1>
  {#if data.titleSearch}
    {@const search = data.titleSearch}
    <search class="title-search" aria-label="Game titles" data-games-search>
      <form method="get" action="/games">
        {#each search.hidden as [name, value], i (i)}<input type="hidden" {name} {value} />{/each}
        <label for="game-title-search">Search by title</label>
        <div class="search-controls">
          <input id="game-title-search" name="q" type="search" value={search.value} maxlength={search.maxLength}
            autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" enterkeyhint="search" />
          <button type="submit" class="btn">Search</button>
        </div>
        <p class="live-search-status sr-only" id="game-title-search-status" role="status" aria-live="polite"></p>
        <div class="live-search-panel" id="game-title-search-panel" hidden></div>
        {#if search.value && !data.games.length && !data.clearSubscriptionHref}<p>No games match your search.</p>{/if}
        {#if search.clearHref}<a href={search.clearHref}>Clear search</a>{/if}
      </form>
    </search>
  {/if}
  {#if data.collection}<p>{data.collection.description}</p>{/if}
  {#if searchingByTitle}
    {@render catalogResults()}
  {/if}
  {#if data.discovery}
    {@const d = data.discovery}
    {@const shelves = d.featured || d.best.length || d.lows.length || d.upcoming.length || d.recent.length || popular.length || d.free.length}
    {#if shelves}<p><a href="#browse-games">Skip to catalog filters</a></p>{/if}
    {@render shelf("Featured deal", d.featured ? [d.featured] : [], undefined, true)}
    {@render shelf("Current discounts", d.best)}
    {@render shelf("Recent recorded lows", d.lows)}
    {@render shelf("Upcoming games", d.upcoming, "/games?preset=upcoming")}
    {@render shelf("New releases", d.recent, "/games?preset=new")}
    {@render shelf("Popular with members", popular)}
    {@render shelf("Free offers", d.free, "/games?preset=free")}
    {#if shelves}<h2 id="browse-games">Browse all games</h2>{/if}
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
  {#if !searchingByTitle}
    {@render catalogResults()}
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
{#if data.titleSearch}{@html searchIsland}{/if}

<style>
  h1 {
    font-size: min(11.25vw, clamp(3rem, 7vw, 5rem));
    margin: 0.5rem 0 1rem;
  }
  :global(.games-page a:not(.btn)) {
    min-height: 44px;
    display: inline-flex;
    align-items: center;
  }
  .title-search { margin-block: 1rem; }
  .title-search form { display: grid; gap: 0.375rem; max-inline-size: 32rem; position: relative; }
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
  .live-search-panel {
    margin-block-start: 0.25rem;
    border: 1px solid var(--border);
    border-radius: 0.75rem;
    background: var(--g2);
    color: var(--t1);
    overflow: hidden;
    contain: layout style;
  }
  .live-search-panel[hidden] { display: none; }
  :global(.live-search-list) {
    list-style: none;
    margin: 0;
    padding: 0.25rem;
    display: grid;
    gap: 0.25rem;
  }
  :global(.live-search-list > li + li) {
    border-top: 1px solid var(--border);
    padding-top: 0.25rem;
  }
  :global(.live-search-option) {
    display: grid !important;
    gap: 0.125rem;
    min-block-size: 44px;
    padding: 0.5rem 0.75rem;
    border-radius: 0.5rem;
    text-decoration: none;
    color: var(--t1);
    align-content: center;
    justify-self: stretch !important;
  }
  :global(.live-search-option:hover),
  :global(.live-search-option[aria-selected="true"]) {
    background: var(--g0);
    outline: 2px solid var(--ember);
    outline-offset: -2px;
  }
  :global(.live-search-option:focus-visible) {
    outline: 3px solid var(--ember);
    outline-offset: -2px;
  }
  :global(.live-search-name) {
    font-weight: 700;
    line-height: 1.25;
  }
  :global(.live-search-meta),
  :global(.live-search-price) {
    color: var(--color-lobby-muted);
    font-size: 0.875rem;
    line-height: 1.3;
  }
  :global(.live-search-price) {
    color: var(--t1);
  }
  :global(.live-search-footer) {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    padding: 0.5rem 0.75rem;
    border-top: 1px solid var(--border);
    font-size: 0.875rem;
  }
  :global(.live-search-message) {
    margin: 0;
    padding: 0.75rem;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem 0.75rem;
  }
  :global(.live-search-action) {
    min-block-size: 44px;
    padding: 0.375rem 0.75rem;
    border: 1px solid var(--t3);
    border-radius: var(--radius-s);
    background: var(--g0);
    color: var(--t1);
    font: inherit;
    font-weight: 600;
    cursor: pointer;
  }
  :global(.live-search-action:focus-visible) {
    outline: 3px solid var(--ember);
    outline-offset: 2px;
  }
  .sorts, .pages { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 1rem; margin-block: 1rem; }
  .sorts a[aria-current="true"] { color: var(--t1); font-weight: 700; text-decoration: underline 2px var(--ember); }
  .sorts a:active { text-decoration-style: double; }
  .label { color: var(--t2); font-size: 0.875rem; }
  .shelf {
    margin-block: 1.5rem;
    content-visibility: auto;
    contain-intrinsic-block-size: auto 24rem;
  }
  .shelf-heading { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 0.5rem 1rem; }
  .games {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 12rem), 1fr));
    gap: 1rem;
    list-style: none;
    padding: 0;
  }
  .games > li {
    content-visibility: auto;
    contain-intrinsic-block-size: auto 18rem;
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
  .card-title { font-size: 1.05rem; line-height: 1.2; overflow-wrap: anywhere; margin: 0 0 0.5rem; }
  .featured .games { grid-template-columns: 1fr; }
  .featured .game-card {
    display: grid;
    grid-template-columns: minmax(0, 7rem) minmax(0, 1fr);
    align-items: center;
    gap: 1rem;
  }
  .featured :is(img, .cover) { margin: 0; }
  p { margin: 0 0 0.375rem; }
  .meta { color: var(--color-lobby-muted); font-size: 0.875rem; }
  .price { font-size: 0.875rem; }
  .badges { display: flex; flex-wrap: wrap; gap: 0.375rem; margin-block: 0.5rem; }
  .badges :global(.tag) { max-width: 100%; white-space: normal; line-height: 1.2; }
  @media (max-width: 35rem) {
    .games { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
</style>
