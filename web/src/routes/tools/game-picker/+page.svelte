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
import "#lib/tools.css";

let { data }: PageProps = $props();
const title = "Game Picker";
const description =
  "Find a multiplayer game your group can play together. Pick for PC or crossplay across PS5, Xbox Series X|S, and PC.";
const canonical = canonicalUrl(`https://${PRODUCTION_APEX}`, GAME_PICKER_PATH);
</script>

<EmberShell {title} {canonical} {description} theme="join">
  <div class="tool">
    <h1>{title}</h1>
    <p class="lead">Find a game your group can play together.</p>

    <div class="picker-panels">
      <form class="card" method="get" action={`${GAME_PICKER_PATH}#picker-result`} aria-labelledby="picker-options">
        <h2 id="picker-options" tabindex="-1">Your group</h2>
        <fieldset class="picker-options">
          <legend>Platforms</legend>
          {#each GAME_PICKER_PLATFORMS as option (option.value)}
            <label>
              <input type="radio" name="platforms" value={option.value} checked={data.filters.platforms === option.value} />
              {option.label}
            </label>
          {/each}
        </fieldset>
        <div class="field">
          <label for="picker-size">Group size</label>
          <select id="picker-size" name="size" value={data.filters.size}>
            {#each GAME_PICKER_SIZES as size (size)}
              <option value={size}>{size} players</option>
            {/each}
          </select>
        </div>
        <div class="actions">
          <button class="btn" type="submit">Pick a game</button>
        </div>
      </form>

      {#if data.pick}
        <section class="card" aria-labelledby="picker-result">
          <h2 id="picker-result" tabindex="-1">{data.pick.title}</h2>
          <p class="muted">{data.pick.activity} · Up to {data.pick.maxSquad} players</p>
          <p><strong>Party platforms</strong> · {data.pick.party}</p>
          <p>{data.pick.note}</p>
          <p>
            {#each data.pick.sources as source, index (source.href)}
              {index === 0 ? "" : " · "}<a href={source.href}>{source.label}</a>
            {/each}
          </p>
          <div class="actions">
            {#if data.pick.nextHref}<a class="btn secondary" href={data.pick.nextHref}>Pick another game</a>{/if}
            <a href="#picker-options">Change group</a>
          </div>
          <p class="muted">Share this page’s URL to send your pick to the group.</p>
        </section>
      {:else if data.submitted}
        <section class="card" aria-labelledby="picker-result">
          <h2 id="picker-result" tabindex="-1">No matching game</h2>
          <p>Try fewer players or change the platforms for a new pick.</p>
          <a href="#picker-options">Change group</a>
        </section>
      {/if}
    </div>
  </div>
</EmberShell>
