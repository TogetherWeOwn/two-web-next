<script lang="ts">
import type { AccountGameLists, SavedEdition } from "../../../src/games/account-lists";
import { gameOfferHref } from "../../../src/games/offer-selection";

let {
  lists,
  editions = [],
  notSaved,
  alertsEnabled = false,
  emailEnabled = false,
  emailStatus = "off",
}: {
  lists: AccountGameLists;
  editions?: SavedEdition[];
  notSaved: boolean;
  alertsEnabled?: boolean;
  emailEnabled?: boolean;
  emailStatus?: "off" | "pending" | "confirmed";
} = $props();
const canSelectEmail = $derived(emailEnabled && emailStatus === "confirmed");
const dollars = (cents: number) => (cents / 100).toFixed(2);
const alertFor = (slug: string) =>
  Object.hasOwn(lists.alerts, slug) ? lists.alerts[slug] : undefined;
const PRICE = "\\d{1,3}(\\.\\d{1,2})?|1000(\\.0{1,2})?";
const empty = { wishlist: "Your wishlist is empty.", ignored: "Your ignore list is empty." };
const sections = $derived([
  { key: "wishlist", title: editions.length ? "Game wishlist" : "Wishlist", games: lists.wishlist },
  { key: "ignored", title: "Ignored", games: lists.ignored },
] as const);
</script>

<section id="account-games" class="profile-panel" aria-labelledby="account-games-heading">
  <h2 id="account-games-heading">Your games</h2>
  <p class="profile-hint">Only you can see these lists.</p>
  {#if notSaved}
    <p role="status" class="notice games-notice">That change could not be saved. Check the details below and try again.</p>
  {/if}
  <form method="post" action="/account/games" aria-label="Add a game">
    <label class="profile-field">
      <span>Game page address</span>
      <input name="game" required aria-describedby="edition-help" maxlength="200" autocomplete="off" placeholder="/games/example-game" />
    </label>
    <p id="edition-help" class="profile-hint">Choose Wishlist to save a game. Links with a selected offer go to Saved editions instead.</p>
    <div class="add-controls">
      <label class="profile-field">
        <span>List</span>
        <select name="list"><option value="wishlist">Wishlist</option><option value="ignored">Ignored</option></select>
      </label>
      <button type="submit" class="btn">Add game</button>
    </div>
  </form>
  {#if emailEnabled || emailStatus !== "off"}
    <h3 id="alert-email-heading">Email price alerts</h3>
    {#if emailStatus === "pending"}
      <p class="profile-hint">Waiting for email confirmation. The link expires after seven days.</p>
    {:else if emailStatus === "confirmed"}
      <p class="profile-hint">{canSelectEmail ? "Email confirmed. Choose Email on the wishlist alerts you want to receive." : "Email confirmed. Email delivery is paused."}</p>
    {/if}
    {#if emailEnabled && emailStatus !== "confirmed"}
      <form method="post" action="/account/games" aria-labelledby="alert-email-heading">
        <div class="profile-field email-field">
          <label for="price-alert-email">Email address (required)</label>
          <input id="price-alert-email" type="email" name="email" autocomplete="email"
            autocorrect="off" autocapitalize="none" spellcheck="false"
            maxlength="254" required aria-describedby="alert-email-help" />
        </div>
        <p id="alert-email-help" class="profile-hint">We’ll use this address for the price alerts you choose and messages to confirm or manage them.</p>
        <button type="submit" class="btn">{emailStatus === "pending" ? "Send another confirmation email" : "Send confirmation email"}</button>
      </form>
    {/if}
    {#if emailStatus !== "off"}
      <form method="post" action="/account/games" aria-labelledby="alert-email-turn-off">
        <input type="hidden" name="email" value="off" />
        <button id="alert-email-turn-off" type="submit" class="btn profile-secondary">Turn off email price alerts</button>
      </form>
    {/if}
  {/if}
  {#if editions.length}
    <h3 id="saved-editions">Saved editions</h3>
    <ul aria-labelledby="saved-editions">
      {#each editions as game (gameOfferHref(game.slug, game))}
        {@const href = gameOfferHref(game.slug, game)}
        {@const title = game.edition ?? game.productId}
        {@const details = [game.platform, game.store.charAt(0).toUpperCase() + game.store.slice(1), game.region.toUpperCase()].filter(Boolean).join(" · ")}
        <li class="edition">
          <div>
            {#if game.published}
              <a href={href}>{game.name} ({title})</a>
            {:else}
              {game.name} ({title}) (no longer listed)
            {/if}
            <small>{details}</small>
          </div>
          <form method="post" action="/account/games" class="remove-form">
            <input type="hidden" name="game" value={href} />
            <input type="hidden" name="list" value="none" />
            <button type="submit" class="btn profile-secondary" aria-label="Remove {game.name} {title} · {details}">Remove</button>
          </form>
        </li>
      {/each}
    </ul>
  {/if}
  {#each sections as section (section.key)}
    <h3 id="account-games-{section.key}">{section.title}</h3>
    {#if alertsEnabled && section.key === "wishlist"}
      <p id="account-games-alert-help" class="profile-hint">
        {canSelectEmail ? "Choose Discord DM, email or both." : "Price alerts go by Discord DM only."}
        Each alert is used once per channel when a wishlist
        game's US Steam price is at or below your price, up to $1000. Stay in the server and allow DMs from
        server members for Discord DMs. Price alerts require a linked Steam listing.
      </p>
    {/if}
    {#if section.games.length === 0}
      <p>{empty[section.key]}</p>
    {:else}
      <ul aria-labelledby="account-games-{section.key}">
        {#each section.games as game (game.igdbId)}
          <li>
            <a href="/games/{game.slug}">{game.name}</a>
            <form method="post" action="/account/games" class="remove-form">
              <input type="hidden" name="game" value={game.slug} /><input type="hidden" name="list" value="none" />
              <button type="submit" class="btn profile-secondary" aria-label="Remove {game.name} from {section.title}">Remove</button>
            </form>
            {#if alertsEnabled && section.key === "wishlist"}
              {@const alert = alertFor(game.slug)}
              {@const priced = !lists.unpriced.includes(game.slug)}
              <div class="alert-row">
                <p class="alert-status">
                  {#if !priced}
                    Price alerts require a linked Steam listing.
                  {:else if alert?.discord}
                    Discord DM when the US Steam price is ${dollars(alert.belowCents)} or less.
                  {:else}
                    No Discord price alert.
                  {/if}
                  {#if alert?.email && canSelectEmail && priced}
                    Email when the US Steam price is ${dollars(alert.belowCents)} or less.
                  {:else if alert?.email && !canSelectEmail}
                    Email delivery is paused. Saving a Discord alert replaces the email selection.
                  {/if}
                </p>
                {#if priced}
                <form method="post" action="/account/games" class="alert-form">
                  <input type="hidden" name="game" value={game.slug} />
                  {#if canSelectEmail}
                    <fieldset aria-describedby="account-games-alert-help">
                      <legend>Send by</legend>
                      <label><input type="checkbox" name="channel" value="discord" checked={alert?.discord ?? true} /> Discord DM</label>
                      <label><input type="checkbox" name="channel" value="email" checked={alert?.email ?? false} /> Email</label>
                    </fieldset>
                  {:else}
                    <input type="hidden" name="channel" value="discord" />
                  {/if}
                  <label>
                    <span>{canSelectEmail ? "Notify" : "Discord DM"} at or below US$</span>
                    <input
                      name="alert"
                      required
                      inputmode="decimal"
                      autocomplete="off"
                      pattern={PRICE}
                      size="8"
                      value={alert && (alert.discord || canSelectEmail) ? dollars(alert.belowCents) : ""}
                      aria-label="{canSelectEmail ? 'Notify' : 'Discord DM'} at or below US$ for {game.name}"
                      aria-describedby="account-games-alert-help"
                    />
                  </label>
                  <button type="submit" class="btn profile-secondary" aria-label="Save alert for {game.name}">Save alert</button>
                </form>
                {/if}
                {#if alert}
                  <form method="post" action="/account/games" class="remove-form">
                    <input type="hidden" name="game" value={game.slug} /><input type="hidden" name="alert" value="off" />
                    <button type="submit" class="btn profile-secondary" aria-label="Turn off alert for {game.name}">Turn off alert</button>
                  </form>
                {/if}
              </div>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  {/each}
  {#if lists.hidden.length > 0}
    <h3 id="account-games-hidden">No longer in the catalog</h3>
    <p>These saved games left the catalog. Any save or removal clears every game still out of the catalog.</p>
    <ul aria-labelledby="account-games-hidden">
      {#each lists.hidden as game (game.igdbId)}
        <li>
          {game.name}
          <form method="post" action="/account/games" class="remove-form">
            <input type="hidden" name="game" value={game.slug} /><input type="hidden" name="list" value="none" />
            <button type="submit" class="btn profile-secondary" aria-label="Remove {game.name}">Remove</button>
          </form>
        </li>
      {/each}
    </ul>
  {/if}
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
  .add-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 1rem; margin-block-start: 1rem; }
  .add-controls .profile-field { margin: 0; }
  .edition { max-inline-size: 34rem; }
  .edition > div { flex: 1 1 9rem; min-inline-size: 0; }
  .edition small { display: block; }
  .edition .btn, .add-controls .btn { padding-inline: 1rem; }
  .edition + .edition { padding-block-start: 0.75rem; border-block-start: 1px solid var(--line); }
  form.remove-form { margin: 0; }
  .alert-row { flex-basis: 100%; display: flex; flex-wrap: wrap; align-items: end; gap: 0.75rem; padding-inline-start: 1rem; border-inline-start: 2px solid var(--line, currentColor); }
  .alert-status { flex-basis: 100%; margin: 0; }
  form.alert-form { margin: 0; display: flex; flex-wrap: wrap; align-items: end; gap: 0.75rem; }
  .alert-form label { display: flex; flex-direction: column; gap: 0.25rem; }
  .alert-form fieldset {
    margin: 0;
    min-inline-size: 0;
    padding: 0 0.75rem;
    background: var(--paper);
    border: 1px solid var(--line);
    border-radius: 0;
  }
  .alert-form fieldset label { flex-direction: row; align-items: center; min-block-size: 3rem; }
  .alert-form input { min-block-size: 3rem; padding-inline: 0.75rem; font: inherit; }
  .alert-form input[type="checkbox"] { min-block-size: auto; accent-color: var(--brand); }
  #alert-email-help { margin-block-end: 0.75rem; }
  .email-field input { min-block-size: 3rem; }
  .alert-form input:user-invalid { outline: 2px solid var(--danger, currentColor); }
  .games-notice { border-inline-start: 4px solid var(--brand); padding: 0.75rem; }
</style>
