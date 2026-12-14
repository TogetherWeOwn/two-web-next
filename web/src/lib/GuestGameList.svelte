<script lang="ts">
import type { GuestGame } from "../../../src/games/guest-games";
import { gameOfferHref, offerKey } from "../../../src/games/offer-selection";

let {
  games,
  persisted,
  member = false,
  onremove,
  oncopy,
  ondecline,
}: {
  games: readonly GuestGame[];
  persisted: boolean;
  member?: boolean;
  onremove?: (key: string) => void;
  oncopy?: (keys: string[]) => void;
  ondecline?: () => void;
} = $props();

const label = (game: GuestGame) =>
  [game.edition ?? "Unknown edition", game.platform ?? "Unknown platform"].join(" · ");
function copy(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
  event.preventDefault();
  oncopy?.(new FormData(event.currentTarget).getAll("offer").map(String));
}
</script>

<section class="guest-games" aria-labelledby="guest-games-heading">
  <h2 id="guest-games-heading">Saved in this browser</h2>
  <p class="muted">Only this browser keeps this list. Other browsers and devices do not see it.</p>
  {#if !persisted}
    <p role="status" class="notice">Your save did not persist. This browser is not keeping saved games, so they are gone when you close this page.</p>
  {/if}
  {#if games.length === 0}
    <p>No saved games in this browser.</p>
  {:else}
    <ul aria-labelledby="guest-games-heading">
      {#each games as game (offerKey(game))}
        <li>
          <a href={gameOfferHref(game.slug, game)}>{game.name}</a>
          <span>{label(game)}</span>
          <button type="button" class="btn profile-secondary" aria-label="Remove {game.name} {label(game)}" onclick={() => onremove?.(offerKey(game))}>Remove</button>
        </li>
      {/each}
    </ul>
    {#if member}
      <form class="copy-offer" aria-labelledby="guest-games-copy" onsubmit={copy}>
        <h3 id="guest-games-copy">Copy to your account?</h3>
        <p>Your account keeps each game once, without its edition. Nothing is copied unless you choose it.</p>
        <fieldset>
          <legend>Games to copy</legend>
          {#each games as game (offerKey(game))}
            <label><input type="checkbox" name="offer" value={offerKey(game)} /> {game.name} ({label(game)})</label>
          {/each}
        </fieldset>
        <button type="submit" class="btn">Copy chosen games</button>
        <button type="button" class="btn profile-secondary" onclick={() => ondecline?.()}>Not now</button>
      </form>
    {/if}
  {/if}
</section>

<style>
  ul { list-style: none; padding: 0; }
  li { display: flex; align-items: center; flex-wrap: wrap; gap: 0.75rem; margin-block: 0.5rem; }
  .btn { min-block-size: 3rem; }
  .notice { border-inline-start: 4px solid var(--brand); padding: 0.75rem; }
  fieldset { margin: 0 0 1rem; border: 1px solid var(--line); }
  fieldset label { display: flex; align-items: center; gap: 0.5rem; min-block-size: 3rem; }
  input[type="checkbox"] { accent-color: var(--brand); }
</style>
