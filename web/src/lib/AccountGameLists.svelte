<script lang="ts">
type Game = { igdbId: number; slug: string; name: string };
let {
  lists,
  notSaved,
}: {
  lists: { wishlist: Game[]; ignored: Game[]; owned: Game[] };
  notSaved: boolean;
} = $props();
const sections = $derived([
  {
    key: "wishlist",
    title: "Wishlist",
    empty: "No games on your wishlist yet.",
    games: lists.wishlist,
  },
  {
    key: "ignored",
    title: "Ignored",
    empty: "You are not ignoring any games.",
    games: lists.ignored,
  },
]);
</script>

<section id="account-games" class="profile-panel" aria-labelledby="account-games-heading">
  <h2 id="account-games-heading">Your games</h2>
  <p class="profile-hint">Only you can see these lists.</p>
  {#if notSaved}
    <p role="status" class="notice games-notice">That game could not be saved. Check the game page address and try again.</p>
  {/if}
  <form method="post" action="/account/games">
    <label class="profile-field">
      <span>Game page address</span>
      <input name="game" required maxlength="200" autocomplete="off" placeholder="/games/example-game" />
    </label>
    <label class="profile-field">
      <span>List</span>
      <select name="list">
        <option value="wishlist">Wishlist</option>
        <option value="ignored">Ignored</option>
      </select>
    </label>
    <button type="submit" class="btn">Add game</button>
  </form>
  {#each sections as section (section.key)}
    <h3 id="account-games-{section.key}">{section.title}</h3>
    {#if section.games.length === 0}
      <p>{section.empty}</p>
    {:else}
      <ul aria-labelledby="account-games-{section.key}">
        {#each section.games as game (game.igdbId)}
          <li>
            <a href="/games/{game.slug}">{game.name}</a>
            <form method="post" action="/account/games" class="remove-form">
              <input type="hidden" name="game" value={game.slug} />
              <input type="hidden" name="list" value="none" />
              <button type="submit" class="btn profile-secondary" aria-label="Remove {game.name} from {section.title}">Remove</button>
            </form>
          </li>
        {/each}
      </ul>
    {/if}
  {/each}
  <h3 id="account-games-owned">Owned on Steam</h3>
  {#if lists.owned.length === 0}
    <p>No owned catalog games yet. Owned games come from Steam library sync.</p>
  {:else}
    <ul aria-labelledby="account-games-owned">
      {#each lists.owned as game (game.igdbId)}
        <li><a href="/games/{game.slug}">{game.name}</a></li>
      {/each}
    </ul>
  {/if}
</section>

<style>
  form { margin-block: 1rem; }
  .btn { min-block-size: 3rem; }
  select { min-block-size: 3rem; padding-inline: 0.75rem; font: inherit; }
  ul { list-style: none; padding: 0; }
  li { display: flex; align-items: center; flex-wrap: wrap; gap: 0.75rem; margin-block: 0.5rem; }
  form.remove-form { margin: 0; }
  .games-notice { border-inline-start: 4px solid var(--brand); padding: 0.75rem; }
</style>
