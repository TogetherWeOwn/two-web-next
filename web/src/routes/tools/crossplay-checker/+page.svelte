<script lang="ts">
import JsonLd from "#lib/JsonLd.svelte";
import EmberShell from "#lib/EmberShell.svelte";
import {
  CROSSPLAY_JOIN,
  CROSSPLAY_MARKDOWN,
  CROSSPLAY_PATH,
  CROSSPLAY_TITLE,
} from "../../../../../src/crossplay";
import { GAME_PICKER_PATH } from "../../../../../src/game-picker";
import { PAGE_DESCRIPTIONS } from "../../../../../src/seo";
import type { PageProps } from "./$types";
import "#lib/tools.css";

let { data }: PageProps = $props();
</script>

<svelte:head>
  <meta name="referrer" content="no-referrer" />
  <link rel="alternate" type="text/markdown" title="Markdown version" href={CROSSPLAY_MARKDOWN} />
</svelte:head>

<EmberShell title={CROSSPLAY_TITLE} canonical={data.canonical} description={PAGE_DESCRIPTIONS.crossplay} theme="join">
  <div class="tool crossplay">
    <h1>{CROSSPLAY_TITLE}</h1>
    <p class="lead">Can your squad play together? Check which platforms can share a party and how many friends can join.</p>
    <p>Need an idea for what to play? <a href={GAME_PICKER_PATH}>Open the Game Picker</a>.</p>

    <form class="card" aria-label="Find compatible games" method="get" action={`${CROSSPLAY_PATH}#crossplay-results`}>
      <div class="field">
        <label for="crossplay-game">Game title</label>
        <input id="crossplay-game" type="search" name="q" value={data.filters.query} maxlength="80" autocomplete="off" placeholder="e.g. Helldivers 2" />
      </div>
      <div class="crossplay-filters">
        {#each data.filterOptions as filter (filter.name)}
          <div class="field">
            <label for={`crossplay-${filter.name}`}>{filter.label}</label>
            <select id={`crossplay-${filter.name}`} name={filter.name} value={data.filters[filter.name]}>
              <option value="">{filter.any}</option>
              {#each filter.options as option (option.value)}
                <option value={option.value}>{option.label}</option>
              {/each}
            </select>
          </div>
        {/each}
      </div>
      <div class="actions">
        <button class="btn" type="submit">Check crossplay</button>
        <a href={CROSSPLAY_PATH}>Clear filters</a>
      </div>
    </form>

    <section aria-labelledby="crossplay-results">
      <h2 id="crossplay-results">{data.results.length} {data.results.length === 1 ? "game" : "games"} found</h2>
      {#if data.results.length === 0}
        <p>No games in the catalog match. Try another title or clear a filter.</p>
      {:else}
        <ul class="crossplay-results">
          {#each data.results as game (game.slug)}
            <li class="card">
              <h3>{#if data.selected}{game.title}{:else}<a href={game.href}>{game.title}</a>{/if}</h3>
              {#if game.platformAnswer}<p><strong>{game.platformAnswer}</strong></p>{/if}
              <p>{game.modeLabel} · {game.activity} · Up to {game.maxSquad} players</p>
              <p><strong>Party pools</strong> · {game.partyPools}</p>
              {#if game.sizeAnswer}<p>{game.sizeAnswer}</p>{/if}
              {#if game.modeAnswer}<p>{game.modeAnswer}</p>{/if}
              <p>{game.note}{#each game.sources as source, index (source.href)}
                {index === 0 ? " " : " · "}<a href={source.href}>{source.label}<span class="sr-only"> for {game.title}</span></a>
              {/each}</p>
            </li>
          {/each}
        </ul>
      {/if}
    </section>

    <section class="card crossplay-cta" aria-labelledby="crossplay-squad">
      <h2 id="crossplay-squad">Find your next squad</h2>
      <p>Meet players in voice or find a game on the community calendar.</p>
      <div class="actions">
        <a class="btn" href={CROSSPLAY_JOIN}>Join TWO Discord</a>
        <a href="/events">Browse events</a>
      </div>
    </section>
    <JsonLd testid="crossplay-jsonld" json={data.jsonLd} />
  </div>
</EmberShell>
