<script lang="ts">
import type { GamesFilterFormModel } from "../../../src/games/browse-form";

let { form }: { form: GamesFilterFormModel } = $props();
</script>

{#if form.removals.length}
  <nav class="refinements" aria-label="Active filters">
    <ul>
      {#each form.removals as item (item.href)}
        <li><a href={item.href}><span class="sr-only">Remove filter:</span> {item.label} <span aria-hidden="true">×</span></a></li>
      {/each}
    </ul>
  </nav>
{/if}
<form class="filters" method="get" action="/games" aria-label="Filter games">
  {#if form.sort}<input type="hidden" name="sort" value={form.sort} />{/if}
  {#each form.hidden as [name, value], i (i)}<input type="hidden" {name} {value} />{/each}
  <fieldset>
    <legend>Game details</legend>
    <div class="choice">
      <label for="games-genre">Genre</label>
      <select id="games-genre" name="genre">
        <option value="" selected={!form.genre}>Any genre</option>
        {#each form.genres as genre (genre)}
          <option value={genre} selected={genre === form.genre}>{genre}</option>
        {/each}
      </select>
      {#if form.otherGenres.length}
        <div class="choice" role="group" aria-label="Other selected genres">
          {#each form.otherGenres as genre (genre)}
            <label><input type="checkbox" name="genre" value={genre} checked /> {genre}</label>
          {/each}
        </div>
      {/if}
    </div>
    <div class="choice">
      <label for="games-age">Player age</label>
      <select id="games-age" name="age" aria-describedby="games-age-help">
        <option value="" selected={!form.age}>Any age</option>
        {#each form.ages as age (age)}
          <option value={age} selected={age === form.age}>{age} years</option>
        {/each}
      </select>
      <small id="games-age-help">An age limit uses the strictest recognized PEGI or ESRB rating and excludes unrated games.</small>
    </div>
  </fieldset>
  <fieldset class="critic-score">
    <legend>IGDB critic score</legend>
    <label for="games-critic">Minimum (1–100)</label>
    <input
      id="games-critic"
      type="number"
      name="critic"
      min="1"
      max="100"
      step="1"
      inputmode="numeric"
      value={form.critic}
      aria-describedby="games-critic-hint"
    />
    <span id="games-critic-hint" class="score-hint">Leave blank to include unrated games.</span>
  </fieldset>
  {#if form.deals}
    <fieldset>
      <legend>Price (USD)</legend>
      <label>From $<input type="number" name="price_min" min="0" max="1000" step="0.01" inputmode="decimal" value={form.priceMin} /></label>
      <label>To $<input type="number" name="price_max" min="0" max="1000" step="0.01" inputmode="decimal" value={form.priceMax} /></label>
      <label><input type="checkbox" name="low" value="1" checked={form.low} /> Historical lows only</label>
    </fieldset>
  {/if}
  <fieldset class="playtime">
    <legend>Playtime</legend>
    <label for="games-ttb">Max main story (hours)</label>
    <span class="hint" id="games-ttb-hint">{form.playtime.min}–{form.playtime.max} hours. Leave blank to clear.</span>
    <input
      id="games-ttb"
      type="number"
      name="ttb"
      min={form.playtime.min}
      max={form.playtime.max}
      step="1"
      inputmode="numeric"
      aria-describedby="games-ttb-hint"
      value={form.playtime.hours}
    />
  </fieldset>
  <fieldset>
    <legend>Release</legend>
    <label>From year <input type="number" name="from" min="1970" max="2100" step="1" inputmode="numeric" value={form.from} /></label>
    <label>To year <input type="number" name="to" min="1970" max="2100" step="1" inputmode="numeric" value={form.to} /></label>
    <label><input type="radio" name="when" value="" checked={!form.when} /> Any time</label>
    <label><input type="radio" name="when" value="new" checked={form.when === "new"} /> Last 90 days</label>
    <label><input type="radio" name="when" value="upcoming" checked={form.when === "upcoming"} /> Upcoming</label>
    {#if form.deals}<label><input type="checkbox" name="preorder" value="1" checked={form.preorder} /> Pre-orders</label>{/if}
  </fieldset>
  <fieldset>
    <legend>Platforms</legend>
    {#each form.platforms as item (item.name)}
      <label><input type="checkbox" name="platform" value={item.name} checked={item.checked} /> {item.label}</label>
    {/each}
  </fieldset>
  <fieldset>
    <legend>Steam reviews</legend>
    <div class="review-field">
      <label for="review-min">Minimum positive (%)</label>
      <input id="review-min" type="number" name="review_min" min="0" max="100" step="1" inputmode="numeric"
        value={form.reviewMin} aria-describedby="review-min-hint" />
      <small id="review-min-hint">Requires reviews checked in the past 24 hours.</small>
    </div>
  </fieldset>
  {#if form.themes.length}
    <fieldset class="themes">
      <legend id="games-themes-label">Themes</legend>
      <select name="tag" aria-labelledby="games-themes-label">
        <option value="" selected={!form.theme}>{form.otherThemes.length ? "No additional theme" : "Any theme"}</option>
        {#each form.themes as theme (theme)}
          <option value={theme} selected={theme === form.theme}>{theme}</option>
        {/each}
      </select>
      {#each form.otherThemes as theme (theme)}
        <label><input type="checkbox" name="tag" value={theme} checked /> {theme}</label>
      {/each}
    </fieldset>
  {/if}
  {#if form.deckVerified !== null}
    <fieldset>
      <legend>Compatibility</legend>
      <label class="deck"><input type="checkbox" name="deck" value="verified" checked={form.deckVerified} /> Steam Deck Verified only</label>
    </fieldset>
  {/if}
  {#if form.subscriptions.length}
    <fieldset aria-describedby="subscriptions-scope">
      <legend>Subscription</legend>
      {#each form.subscriptions as item (item.name)}
        <label for={`subscription-${item.name}`}>
          <input id={`subscription-${item.name}`} type="checkbox" name="subscription" value={item.name} checked={item.checked} /> {item.label}
        </label>
      {/each}
      <p id="subscriptions-scope">U.S. catalogs. Availability varies by plan and platform.</p>
    </fieldset>
  {/if}
  <p class="actions">
    <button type="submit" class="btn">Apply filters</button>
    {#if form.clearHref}<a href={form.clearHref}>Clear filters</a>{/if}
  </p>
</form>

<style>
  .refinements ul { display: flex; flex-wrap: wrap; gap: 0.5rem; margin: 1rem 0 0; padding: 0; list-style: none; }
  .refinements a {
    display: inline-block;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--g2);
    padding: 0.25rem 0.75rem;
    color: inherit;
  }
  .filters { display: flex; flex-wrap: wrap; align-items: start; gap: 0.75rem; margin-block: 1rem; accent-color: var(--ember); }
  .filters fieldset {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem 1rem;
    margin: 0;
    border: 1px solid var(--border);
    border-radius: 0.75rem;
    background: var(--g2);
    color: inherit;
    padding: 0.5rem 0.75rem 0.75rem;
  }
  .filters legend { padding-inline: 0.25rem; font-weight: 700; }
  .filters label { display: inline-flex; align-items: center; gap: 0.375rem; }
  .filters .choice { display: grid; align-content: start; gap: 0.25rem; min-inline-size: 0; }
  .filters select { min-block-size: 3rem; max-inline-size: 100%; font: inherit; }
  .filters small { max-inline-size: 30ch; }
  .filters .deck { min-block-size: 3rem; }
  .filters input[type="number"] {
    width: 5.5rem;
    background: var(--g0);
    color: var(--t1);
    border: 1px solid var(--t3);
    border-radius: var(--radius-s);
  }
  .filters input:is([type="checkbox"], [type="radio"]):not(:focus-visible) {
    outline: 1px solid var(--t3);
    outline-offset: 1px;
  }
  .filters input[type="checkbox"] { border-radius: 2px; }
  .filters input[type="radio"] { border-radius: 50%; }
  .review-field { display: grid; justify-items: start; gap: 0.375rem; }
  .review-field input { font: inherit; min-block-size: 2rem; }
  @media (pointer: coarse) { .review-field input { min-block-size: 3rem; } }
  .themes { min-inline-size: 0; max-inline-size: 100%; }
  .themes select { min-inline-size: 0; max-inline-size: 100%; min-block-size: 2rem; font: inherit; }
  .themes label { overflow-wrap: anywhere; }
  @media (pointer: coarse) {
    .themes select { min-block-size: 3rem; }
  }
  .filters .playtime {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: 0.25rem 0.75rem;
    min-inline-size: 0;
  }
  .playtime input { grid-column: 2; grid-row: 1 / span 2; font: inherit; min-block-size: 3rem; padding-inline: 0.5rem; }
  .playtime .hint { grid-column: 1; color: var(--color-lobby-muted); font-size: 0.875rem; }
  .filters .critic-score { display: grid; justify-items: start; gap: 0.375rem; }
  .critic-score input { font: inherit; min-block-size: 3rem; padding-inline: 0.5rem; }
  .score-hint { color: var(--color-lobby-muted); font-size: 0.875rem; }
  #subscriptions-scope { flex-basis: 100%; margin: 0; color: var(--color-lobby-muted); font-size: 0.875rem; }
  .filters .actions { flex-basis: 100%; display: flex; align-items: center; gap: 1rem; }
</style>
