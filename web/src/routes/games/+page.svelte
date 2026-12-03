<script lang="ts">
import Shell from "#lib/Shell.svelte";
import Tag from "#lib/Tag.svelte";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();

const count = new Intl.NumberFormat("en");
const released = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });
</script>

<Shell title={data.page > 1 ? `Games · page ${data.page}` : "Games"} canonical={data.canonical}
  theme="schedule" mainClass="events-page"
  description="Browse games on Together We Own with genres, platforms, release dates and how many members own or play each one.">
  <h1>Games</h1>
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
    <form class="filters" method="get" action="/games" aria-label="Filter games">
      {#if f.preset}<input type="hidden" name="preset" value={f.preset} />{/if}
      {#if f.sort}<input type="hidden" name="sort" value={f.sort} />{/if}
      {#each f.hidden as [name, value], i (i)}<input type="hidden" {name} {value} />{/each}
      {#if f.deals}
        <fieldset>
          <legend>Price (USD)</legend>
          <label>From $<input type="number" name="price_min" min="0" max="1000" step="1" inputmode="numeric" value={f.priceMin} /></label>
          <label>To $<input type="number" name="price_max" min="0" max="1000" step="1" inputmode="numeric" value={f.priceMax} /></label>
          <label><input type="checkbox" name="low" value="1" checked={f.low} /> Historical lows only</label>
        </fieldset>
      {/if}
      <fieldset>
        <legend>Release</legend>
        <label>From year <input type="number" name="from" min="1970" max="2100" step="1" inputmode="numeric" value={f.from} /></label>
        <label>To year <input type="number" name="to" min="1970" max="2100" step="1" inputmode="numeric" value={f.to} /></label>
        <label><input type="radio" name="when" value="" checked={!f.when} /> Any time</label>
        <label><input type="radio" name="when" value="new" checked={f.when === "new"} /> Last 90 days</label>
        <label><input type="radio" name="when" value="upcoming" checked={f.when === "upcoming"} /> Upcoming</label>
        {#if f.deals}<label><input type="checkbox" name="preorder" value="1" checked={f.preorder} /> Pre-orders</label>{/if}
      </fieldset>
      <fieldset>
        <legend>Platforms <span class="hint">(up to five)</span></legend>
        {#each f.platforms as item (item.name)}
          <label><input type="checkbox" name="platform" value={item.name} checked={item.checked} /> {item.label}</label>
        {/each}
      </fieldset>
      <p class="actions">
        <button type="submit" class="btn">Apply filters</button>
        {#if f.active}<a href="/games">Clear filters</a>{/if}
      </p>
    </form>
  {/if}
  {#if data.games.length}
    <ul class="games" role="list">
      {#each data.games as game (game.slug)}
        <li>
          <article class="game-card">
            {#if game.coverUrl}
              <img src={game.coverUrl} alt="" width="264" height="374" loading="lazy" referrerpolicy="no-referrer" />
            {:else}
              <div class="cover" aria-hidden="true"></div>
            {/if}
            <h2><a href={`/games/${game.slug}`}>{game.name}</a></h2>
            {#if game.releaseDate}
              <p class="meta">Released <time datetime={game.releaseDate}>{released.format(new Date(game.releaseDate))}</time></p>
            {/if}
            {#if game.genres.length}<p class="meta">{game.genres.slice(0, 3).join(", ")}</p>{/if}
            {#if game.platforms.length}<p class="meta">{game.platforms.slice(0, 3).join(", ")}</p>{/if}
            {#if game.community?.owned || game.community?.played_this_month}
              <p class="badges">
                {#if game.community.owned}<Tag variant="echo">{count.format(game.community.owned)}+ members own</Tag>{/if}
                {#if game.community.played_this_month}<Tag variant="ok">{count.format(game.community.played_this_month)}+ played this month</Tag>{/if}
              </p>
            {/if}
            <p class="price">Store prices coming soon</p>
          </article>
        </li>
      {/each}
    </ul>
  {:else if data.filters?.active}
    <p>No games match these filters.</p>
  {:else}
    <p>No games are listed yet.</p>
  {/if}
  {#if data.prevHref || data.nextHref}
    <nav class="pages" aria-label="Game pages">
      {#if data.prevHref}<a href={data.prevHref} rel="prev">Previous page</a>{/if}
      <span>Page {data.page}</span>
      {#if data.nextHref}<a href={data.nextHref} rel="next">Next page</a>{/if}
    </nav>
  {/if}
  <p>Game data from <a href="https://www.igdb.com/">IGDB.com</a>. Community counts are rounded down to the nearest 5 and appear only from 10 member accounts.</p>
</Shell>

<style>
  .sorts, .pages { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 1rem; margin-block: 1rem; }
  .sorts a[aria-current="true"] { font-weight: 700; text-decoration: none; }
  .filters { display: flex; flex-wrap: wrap; gap: 0.75rem; margin-block: 1rem; }
  .filters fieldset {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem 1rem;
    margin: 0;
    border: 1px solid var(--color-lobby-line);
    border-radius: 0.75rem;
    background: var(--color-lobby-raised);
    color: inherit;
    padding: 0.5rem 0.75rem 0.75rem;
  }
  .filters legend { padding-inline: 0.25rem; font-weight: 700; }
  .filters label { display: inline-flex; align-items: center; gap: 0.375rem; }
  .filters input[type="number"] { width: 5.5rem; }
  .label { color: var(--color-lobby-muted); font-size: 0.875rem; }
  .filters .actions { flex-basis: 100%; display: flex; align-items: center; gap: 1rem; }
  .hint { color: var(--color-lobby-muted); font-weight: 400; }
  .games {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 12rem), 1fr));
    gap: 1rem;
    list-style: none;
    padding: 0;
  }
  .game-card {
    height: 100%;
    border: 1px solid var(--color-lobby-line);
    border-radius: 0.75rem;
    background: var(--color-lobby-raised);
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
  .cover { border: 1px dashed var(--color-lobby-line); }
  h2 { font-size: 1.05rem; line-height: 1.2; overflow-wrap: anywhere; margin: 0 0 0.5rem; }
  p { margin: 0 0 0.375rem; }
  .meta, .price { color: var(--color-lobby-muted); font-size: 0.875rem; }
  .badges { display: flex; flex-wrap: wrap; gap: 0.375rem; margin-block: 0.5rem; }
  .badges :global(.tag) { max-width: 100%; white-space: normal; line-height: 1.2; }
  @media (max-width: 35rem) {
    .games { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
</style>
