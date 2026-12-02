<script lang="ts">
import Shell from "#lib/Shell.svelte";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
</script>

<Shell title={data.page === 1 ? "Games" : `Games · Page ${data.page}`} canonical={data.canonical} theme="schedule" mainClass="events-page"
  description="Browse games in the Together We Own catalog for game details, supported platforms, and verified store offers.">
  <h1>Games</h1>
  {#if data.dealsEnabled}<p><a href="/deals">Browse game deals</a></p>{/if}
  {#if data.games.length}
    <ul class="wrap-anywhere">
      {#each data.games as game (game.slug)}
        <li><a href={`/games/${game.slug}`}>{game.name}</a></li>
      {/each}
    </ul>
    {#if data.page > 1 || data.hasNext}
      <nav aria-label="Game catalog pages">
        {#if data.page > 1}<a rel="prev" href={data.page === 2 ? "/games" : `/games?page=${data.page - 1}`}>Previous page</a>{/if}
        <span>Page {data.page}</span>
        {#if data.hasNext}<a rel="next" href={`/games?page=${data.page + 1}`}>Next page</a>{/if}
      </nav>
    {/if}
    <p>Game data from <a href="https://www.igdb.com/">IGDB.com</a>.</p>
  {:else}
    <p>There are no games in the catalog yet.</p>
  {/if}
</Shell>

<style>
  nav {
    display: flex;
    flex-wrap: wrap;
    gap: 1rem;
  }
</style>
