<script lang="ts">
import type { GamesFilterFormModel } from "../../../src/games/browse-form";

let { form }: { form: GamesFilterFormModel } = $props();
</script>

<form class="filters" method="get" action="/games" aria-label="Filter games">
  {#if form.sort}<input type="hidden" name="sort" value={form.sort} />{/if}
  {#each form.hidden as [name, value], i (i)}<input type="hidden" {name} {value} />{/each}
  {#if form.deals}
    <fieldset>
      <legend>Price (USD)</legend>
      <label>From $<input type="number" name="price_min" min="0" max="1000" step="1" inputmode="numeric" value={form.priceMin} /></label>
      <label>To $<input type="number" name="price_max" min="0" max="1000" step="1" inputmode="numeric" value={form.priceMax} /></label>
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
  <p class="actions">
    <button type="submit" class="btn">Apply filters</button>
    {#if form.active}<a href="/games">Clear filters</a>{/if}
  </p>
</form>

<style>
  .filters { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 0.75rem; margin-block: 1rem; }
  .filters fieldset {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem 1rem;
    margin: 0;
    border: 1px solid var(--color-lobby-line);
    border-radius: 0.75rem;
    background: var(--color-lobby-raised);
    color: inherit;
    padding: 0.5rem 0.75rem 0.75rem;
  }
  .filters legend { padding-inline: 0.25rem; font-weight: 700; }
  .filters label { display: inline-flex; align-items: center; gap: 0.375rem; }
  .filters input[type="number"] { width: 5.5rem; }
  .filters .playtime {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: 0.25rem 0.75rem;
    min-inline-size: 0;
  }
  .playtime input { grid-column: 2; grid-row: 1 / span 2; font: inherit; min-block-size: 3rem; padding-inline: 0.5rem; }
  .playtime .hint { grid-column: 1; color: var(--color-lobby-muted); font-size: 0.875rem; }
  .filters .actions { flex-basis: 100%; display: flex; align-items: center; gap: 1rem; }
</style>
