<script lang="ts">
import EmberShell from "#lib/EmberShell.svelte";
import {
  GAME_PICKER_PATH,
  GAME_PICKER_PLATFORMS,
  GAME_PICKER_SIZES,
} from "../../../../../src/game-picker";
import { PRODUCTION_APEX } from "../../../../../src/http/robots";
import { canonicalUrl } from "../../../../../src/seo";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
const title = "Game Picker";
const description =
  "Find a multiplayer game your group can play together. Pick for PC or crossplay across PS5, Xbox Series X|S, and PC.";
const canonical = canonicalUrl(`https://${PRODUCTION_APEX}`, GAME_PICKER_PATH);
</script>

<EmberShell {title} {canonical} {description} theme="join">
  <div class="picker">
    <header class="intro">
      <h1>{title}</h1>
      <p>Find a game your group can play together.</p>
    </header>

    <div class="picker-panels">
      <form class="picker-panel" method="get" action={`${GAME_PICKER_PATH}#picker-result`} aria-labelledby="picker-options">
        <h2 id="picker-options" tabindex="-1">Your group</h2>
        <fieldset>
          <legend>Platforms</legend>
          {#each GAME_PICKER_PLATFORMS as option (option.value)}
            <label class="platform">
              <input type="radio" name="platforms" value={option.value} checked={data.filters.platforms === option.value} />
              {option.label}
            </label>
          {/each}
        </fieldset>
        <label class="size" for="picker-size">Group size</label>
        <select id="picker-size" name="size" value={data.filters.size}>
          {#each GAME_PICKER_SIZES as size (size)}
            <option value={size}>{size} players</option>
          {/each}
        </select>
        <button class="btn" type="submit">Pick a game</button>
      </form>

      {#if data.pick}
        <section class="picker-panel" aria-labelledby="picker-result">
          <h2 class="game-title" id="picker-result" tabindex="-1">{data.pick.title}</h2>
          <p class="activity">{data.pick.activity} · Up to {data.pick.maxSquad} players</p>
          <p><strong>Party platforms</strong> · {data.pick.party}</p>
          <p>{data.pick.note}</p>
          <p class="sources">
            {#each data.pick.sources as source, index (source.href)}
              {index === 0 ? "" : " · "}<a href={source.href}>{source.label}</a>
            {/each}
          </p>
          <div class="result-actions">
            {#if data.pick.nextHref}<a href={data.pick.nextHref}>Pick another game</a>{/if}
            <a href="#picker-options">Change group</a>
          </div>
          <p class="share-note">Share this page’s URL to send your pick to the group.</p>
        </section>
      {:else if data.submitted}
        <section class="picker-panel" aria-labelledby="picker-result">
          <h2 id="picker-result" tabindex="-1">No matching game</h2>
          <p>Try fewer players or change the platforms for a new pick.</p>
          <a href="#picker-options">Change group</a>
        </section>
      {/if}
    </div>
  </div>
</EmberShell>

<style>
  .picker {
    max-width: 62rem;
    margin-inline: auto;
    padding-block: clamp(1.5rem, 5vw, 4rem);
  }

  .intro { margin-block-end: 1.75rem; }
  .intro h1 {
    margin: 0;
    font-size: clamp(2.5rem, 6vw, 4.5rem);
    line-height: 1;
  }
  .intro p {
    margin-block: 0.75rem 0;
    color: var(--color-lobby-muted);
  }

  .picker-panels {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 22rem), 1fr));
    gap: 1rem;
    align-items: start;
  }
  .picker .picker-panel {
    max-width: 36rem;
    padding: clamp(1rem, 3vw, 1.75rem);
    background: var(--color-lobby-raised);
    border: 1px solid var(--color-lobby-line);
    border-radius: 0.75rem;
  }
  .picker-panel h2 {
    margin: 0;
    font-size: 1.5rem;
    scroll-margin-block-start: 1rem;
  }
  .picker-panel .game-title {
    font-size: clamp(1.75rem, 4vw, 2.5rem);
    line-height: 1.1;
  }

  fieldset {
    margin: 1rem 0;
    padding: 0;
    border: 0;
    background: transparent;
    min-inline-size: 0;
  }
  legend { padding: 0; }
  legend, .size { font-weight: 650; }
  .platform {
    display: flex;
    align-items: center;
    gap: 0.625rem;
    min-height: 2.75rem;
    padding: 0.375rem 0.625rem;
    margin-block-start: 0.375rem;
    border: 1px solid var(--color-lobby-line);
    border-radius: 0.375rem;
    cursor: pointer;
  }
  input {
    flex: 0 0 auto;
    width: 1rem;
    height: 1rem;
    accent-color: var(--color-lobby-accent);
  }
  .platform:has(input:checked) {
    border-color: var(--color-lobby-accent);
    background: var(--color-lobby-surface);
  }
  .size { display: block; }
  select {
    display: block;
    width: 100%;
    min-height: 2.75rem;
    margin-block: 0.375rem 1rem;
    padding-inline: 0.625rem;
    font: inherit;
    color: inherit;
    background: var(--color-lobby-surface);
    border: 1px solid currentColor;
    border-radius: 0.375rem;
  }

  .picker-panel p { margin-block: 0.75rem 0; }
  .activity, .share-note { color: var(--color-lobby-muted); }
  .sources, .share-note { font-size: 0.875rem; }
  .result-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.625rem 1rem;
    margin-block-start: 1.25rem;
  }
  .picker-panel > a {
    display: inline-block;
    margin-block-start: 1rem;
  }
</style>
