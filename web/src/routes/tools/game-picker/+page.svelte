<script lang="ts">
import Shell from "#lib/Shell.svelte";
import {
  CROSSPLAY_PATH,
  GAME_PICKER_CHOICES,
  GAME_PICKER_PATH,
} from "../../../../../src/crossplay";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
</script>

<Shell
  title="Game Picker"
  canonical={data.canonical}
  description="Find a multiplayer game your group can play together on PC or across PS5, Xbox and PC. Check party sizes and share your pick."
  theme="join"
  hideAccount
>
  <div class="picker">
    <h1>Game Picker</h1>
    <p>Find a game your group can play together. Pick the platforms your group uses.</p>

    <search>
      <form method="get" action={GAME_PICKER_PATH}>
        <fieldset>
          <legend>Platforms playing together</legend>
          {#each GAME_PICKER_CHOICES as choice (choice.value)}
            <label for={`platform-${choice.value}`}>
              <input id={`platform-${choice.value}`} type="radio" name="platforms" value={choice.value} checked={data.platforms === choice.value} />
              {choice.label}
            </label>
          {/each}
        </fieldset>
        <button class="btn" type="submit">Find games</button>
      </form>
    </search>

    <section aria-labelledby="picker-results">
      {#if data.selected}
        {@const game = data.selected}
        <h2 id="picker-results">{game.title}</h2>
        <p>{game.modeLabel} · {game.activity} · Up to {game.maxSquad} players</p>
        <p>{game.note}</p>
        <p>Share this page’s address to send your group this game and platform choice.</p>
        <p class="picker-links">
          <a href={data.listHref}>Choose another game</a>
          <a href={game.href}>Check party details</a>
        </p>
      {:else if !data.games.length}
        <h2 id="picker-results">No matching games</h2>
        {#if data.isGameLink}
          <p>This game is unavailable for the selected platforms. <a href={data.listHref}>See all matches for this choice</a>.</p>
        {:else}
          <p>Try the other platform choice to see more games.</p>
        {/if}
        <a href={data.alternateHref}>{data.platforms === "all" ? "Show PC games" : "Show crossplay games"}</a>
      {:else}
        <h2 id="picker-results">{data.games.length} {data.games.length === 1 ? "game" : "games"} found</h2>
        <ul class="picker-results">
          {#each data.games as game (game.slug)}
            <li>
              <h3><a href={game.pickerHref}>{game.title}</a></h3>
              <p>{game.modeLabel} · {game.activity} · Up to {game.maxSquad} players</p>
            </li>
          {/each}
        </ul>
        <a href={CROSSPLAY_PATH}>Check more platform combinations</a>
      {/if}
    </section>
  </div>
</Shell>

<style>
  .picker {
    max-inline-size: 46rem;
    margin-inline: auto;
    padding: 2rem 1rem 3rem;
  }

  .picker h1 {
    margin-block: 0 0.75rem;
  }

  form, .picker-results li {
    background: var(--color-lobby-raised);
    border: 1px solid var(--color-lobby-line);
    border-radius: 0.75rem;
    padding: 1rem;
  }

  fieldset {
    background: transparent;
    margin: 0 0 0.75rem;
    border: 0;
    padding: 0;
    min-inline-size: 0;
  }

  legend {
    padding: 0;
    font-weight: 700;
  }

  label {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    min-block-size: 3rem;
    cursor: pointer;
  }

  input {
    accent-color: var(--color-lobby-accent);
    inline-size: 1.125rem;
    block-size: 1.125rem;
    margin: 0;
    flex-shrink: 0;
  }

  button {
    min-block-size: 3rem;
  }

  .picker :is(a, button, input):focus-visible {
    outline: 2px solid var(--color-lobby-accent);
    outline-offset: 3px;
  }

  .picker-results {
    display: grid;
    gap: 0.75rem;
    list-style: none;
    padding: 0;
  }

  .picker-results :is(h3, p) {
    margin: 0;
  }

  .picker-results p {
    margin-block-start: 0.25rem;
  }

  .picker-links {
    display: flex;
    flex-wrap: wrap;
    gap: 0.75rem 1.5rem;
  }
</style>
