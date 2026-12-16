<script lang="ts">
import {
  GUEST_COPY_DECLINED,
  GUEST_GAMES_PATH,
  type GuestGame,
} from "../../../src/games/guest-games";
import { gameOfferHref, offerKey } from "../../../src/games/offer-selection";

let {
  games,
  persisted,
  member = false,
  returnTo = "/profile",
}: {
  games: readonly GuestGame[];
  persisted: boolean;
  member?: boolean;
  returnTo?: string;
} = $props();

const edition = (game: GuestGame) =>
  [game.edition ?? "Unknown edition", game.platform ?? "Unknown platform"].join(" · ");

/** Edition and platform, plus the game page, or the store and product, for games that read alike. */
const label = (game: GuestGame) => {
  const alike = games.filter(
    (other) => other.name === game.name && edition(other) === edition(game),
  );
  if (alike.length < 2) return edition(game);
  const sharesPage = alike.some((other) => other !== game && other.slug === game.slug);
  const store = game.store.charAt(0).toUpperCase() + game.store.slice(1);
  return [edition(game), sharesPage ? `${store} ${game.productId}` : `/games/${game.slug}`].join(
    " · ",
  );
};
</script>

<section id="saved-games" class="guest-games" aria-labelledby="guest-games-heading">
  <h2 id="guest-games-heading">Saved in this browser</h2>
  <p class="muted">Only this browser keeps this list. Other browsers and devices do not see it.</p>
  {#if !persisted}
    {#if games.length}
      <p role="status" class="notice">Your save did not persist. There is no room for that edition in this browser's list. The games below are still saved.</p>
    {:else}
      <p role="status" class="notice">Your save did not persist, so nothing is saved in this browser. It may be blocking cookies for this site. You can keep browsing.</p>
    {/if}
  {/if}
  {#if games.length === 0}
    <p>No saved games in this browser.</p>
  {:else}
    <ul aria-labelledby="guest-games-heading">
      {#each games as game (offerKey(game))}
        <li>
          <a href={gameOfferHref(game.slug, game)}>{game.name}</a>
          <span>{label(game)}</span>
          <form method="post" action={GUEST_GAMES_PATH}>
            <input type="hidden" name="intent" value="remove" />
            <input type="hidden" name="offer" value={offerKey(game)} />
            <input type="hidden" name="return" value={returnTo} />
            <button type="submit" class="btn profile-secondary" aria-label="Remove {game.name} {label(game)}">Remove</button>
          </form>
        </li>
      {/each}
    </ul>
    {#if member}
      <form method="post" action={GUEST_GAMES_PATH} class="copy-offer" aria-labelledby="guest-games-copy">
        <h3 id="guest-games-copy">Copy to your account?</h3>
        <p>Your account keeps each game once, without its edition. Nothing is copied unless you choose it.</p>
        <input type="hidden" name="intent" value="copy" />
        <fieldset>
          <legend>Games to copy</legend>
          {#each games as game (offerKey(game))}
            <label><input type="checkbox" name="offer" value={offerKey(game)} /> {game.name} ({label(game)})</label>
          {/each}
        </fieldset>
        <button type="submit" class="btn">Copy chosen games</button>
        <a class="btn profile-secondary" href={GUEST_COPY_DECLINED}>Not now</a>
      </form>
    {/if}
  {/if}
</section>

<style>
  ul { list-style: none; padding: 0; }
  li { display: flex; align-items: center; flex-wrap: wrap; gap: 0.75rem; margin-block: 0.5rem; }
  li form { margin: 0; margin-inline-start: auto; }
  .btn { min-block-size: 3rem; }
  .notice { border-inline-start: 4px solid var(--brand); padding: 0.75rem; }
  fieldset { margin: 0 0 1rem; background: var(--paper); border: 1px solid var(--line); }
  fieldset label { display: flex; align-items: center; gap: 0.5rem; min-block-size: 3rem; }
  input[type="checkbox"] { accent-color: var(--brand); }
</style>
