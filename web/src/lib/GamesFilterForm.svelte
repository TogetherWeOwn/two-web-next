<script lang="ts">
import type { GamesFilterFormModel } from "../../../src/games/browse-form";

let { form }: { form: GamesFilterFormModel } = $props();
</script>

{#if form.removals.length}
  <nav class="refinements" aria-label="Active filters">
    <ul class="chips">
      {#each form.removals as item (item.href)}
        <li><a href={item.href}><span class="sr-only">Remove filter:</span> {item.label} <span aria-hidden="true">×</span></a></li>
      {/each}
    </ul>
  </nav>
{/if}
<details class="filter-panel" open={form.removals.length > 0}>
<summary>Filters</summary>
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
</details>

<style>
  .filter-panel { margin-block: 0 1.25rem; border: 1px solid var(--color-hair2); border-radius: var(--radius-l); background: var(--ember-card); }
  .filter-panel summary { padding: 12px 20px; }
  .filter-panel summary::marker { color: var(--ember); }
  .filters {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 17rem), 1fr));
    align-items: start;
    gap: 1.25rem 1.75rem;
    padding: 8px 20px 20px;
  }
  .filters fieldset {
    display: flex;
    flex-wrap: wrap;
    align-content: start;
    gap: 0.5rem 1rem;
    min-inline-size: 0;
    margin: 0;
    padding: 0;
    border: 0;
    background: none;
  }
  .filters legend {
    padding: 0 0 8px;
    color: var(--t3);
    font: var(--text-label) / 1.4 var(--font-data);
    letter-spacing: var(--tracking-label);
    text-transform: uppercase;
  }
  .filters label { display: inline-flex; align-items: center; gap: 0.5rem; min-block-size: 32px; }
  .filters label:has(input:is([type="checkbox"], [type="radio"])) { font-weight: var(--font-weight-regular); }
  .filters .choice { display: grid; align-content: start; gap: 0.25rem; min-inline-size: 0; }
  .filters fieldset > .choice, .filters select { inline-size: 100%; }
  .filters input[type="number"] { inline-size: 5.5rem; }
  .filters :is(small, .hint, .score-hint, #subscriptions-scope) { flex-basis: 100%; margin: 0; color: var(--t3); font-size: var(--text-small); }
  .themes label { overflow-wrap: anywhere; }
  .review-field, .filters .critic-score, .filters .playtime { display: grid; justify-items: start; gap: 0.25rem; }
  .filters .actions { grid-column: 1 / -1; display: flex; align-items: center; gap: 1rem; margin: 0; }
  @media (pointer: coarse) {
    .filters label { min-block-size: 44px; }
  }
</style>
