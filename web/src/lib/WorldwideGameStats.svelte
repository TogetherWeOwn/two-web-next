<script lang="ts">
import { IGDB_POPULARITY_LABELS } from "../../../src/games/detail-constants";
import type { GdaGlobalRank } from "../../../src/games/gda";
import type { GlobalRank } from "../../../src/games/global-ranks";
import type { GameDetails } from "../../../src/games/igdb-details";
import type { SteamPopularity } from "../../../src/games/worldwide-popularity";

let {
  steam,
  igdb,
  ranks = [],
  blended,
}: {
  steam: SteamPopularity | null;
  igdb: GameDetails | null;
  ranks?: (GlobalRank & { sortHref?: string })[];
  blended?: GdaGlobalRank;
} = $props();
const numbers = new Intl.NumberFormat("en");
const scores = new Intl.NumberFormat("en", { maximumFractionDigits: 1 });
const indices = new Intl.NumberFormat("en", { maximumSignificantDigits: 4 });
const days = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", timeZone: "UTC" });
const checked = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});
const played = $derived(steam?.players);
const reviews = $derived(steam?.reviews);
const peaks = $derived([
  { label: "24h sampled peak", count: played?.peak24h },
  { label: "7d sampled peak", count: played?.peak7d },
  { label: "30d sampled peak", count: played?.peak30d },
]);
</script>

{#if blended || ranks.length || played || reviews || igdb?.popularity?.length || igdb?.critics || igdb?.players}
  <section aria-labelledby="game-worldwide">
    <h2 id="game-worldwide">Global</h2>

    {#if blended || ranks.length}
      <h3>Ranks</h3>
      <dl class="fact-tiles">
        {#if blended}
          <div>
            <dt>Blended popularity</dt>
            <dd>#{numbers.format(blended.rank)} · {blended.source}</dd>
            <dd>As of <time datetime={blended.observedAt}>{checked.format(new Date(blended.observedAt))} UTC</time></dd>
          </div>
        {/if}
        {#each ranks as rank (rank.key)}
          <div>
            <dt>{#if rank.sortHref}<a href={rank.sortHref}>{rank.label}</a>{:else}{rank.label}{/if}</dt>
            <dd>#{numbers.format(rank.rank)} · <a href={rank.url} rel="noreferrer">{rank.source}</a></dd>
            <dd>As of <time datetime={rank.observedAt}>{checked.format(new Date(rank.observedAt))} UTC</time></dd>
          </div>
        {/each}
      </dl>
      {#if blended}
        <p class="muted">Blended from Steam player samples and IGDB popularity ranks. {blended.notice}</p>
      {/if}
    {/if}

    {#if played || reviews}
      <h3>Steam</h3>
      <dl class="fact-tiles">
        {#if played}
          <div><dt>Latest players</dt><dd>{numbers.format(played.latest)}</dd></div>
          {#each peaks as peak}
            {#if peak.count != null}
              <div><dt>{peak.label}</dt><dd>{numbers.format(peak.count)}</dd></div>
            {/if}
          {/each}
        {/if}
        {#if reviews}
          <div>
            <dt>Reviews</dt>
            <dd>{numbers.format(reviews.total)}{reviews.total ? ` · ${scores.format(reviews.positive / reviews.total * 100)}% positive` : ""}</dd>
          </div>
        {/if}
      </dl>
      {#if played}
        <p class="muted">Latest sample <time datetime={played.checkedAt}>{checked.format(new Date(played.checkedAt))} UTC</time></p>
        {#if played.trend.length > 1}
          <h4>Daily sampled peaks (UTC)</h4>
          <ul class="trend" role="list">
            {#each played.trend as day (day.date)}
              <li>
                <time datetime={day.date}>{days.format(new Date(day.date))}</time>
                {#if day.peak !== null}
                  <meter aria-hidden="true" min="0" max={Math.max(1, played.peak7d ?? 0)} value={day.peak}></meter>
                {/if}
                <span class="trend-value">{day.peak === null ? "No data" : numbers.format(day.peak)}</span>
              </li>
            {/each}
          </ul>
        {/if}
      {/if}
      {#if steam}
        <p class="muted">Data: <a href={`https://store.steampowered.com/app/${steam.appId}/`} rel="noreferrer">Steam</a></p>
      {/if}
    {/if}

    {#if igdb?.popularity?.length || igdb?.critics || igdb?.players}
      <h3>IGDB</h3>
      <dl class="fact-tiles">
        {#each igdb.popularity ?? [] as metric (metric.type)}
          <div><dt>{IGDB_POPULARITY_LABELS[metric.type]}</dt><dd>{metric.type === 5 ? numbers.format(metric.value) : indices.format(metric.value)}</dd></div>
        {/each}
        {#each [{ label: "Critic score", rating: igdb.critics }, { label: "IGDB user score", rating: igdb.players }] as entry}
          {#if entry.rating}
            <div>
              <dt>{entry.label}</dt>
              <dd>{scores.format(entry.rating.score)}/100{entry.rating.count ? ` · ${numbers.format(entry.rating.count)} ratings` : ""}</dd>
            </div>
          {/if}
        {/each}
      </dl>
      <p class="muted">Data from <a href="https://www.igdb.com/" rel="noreferrer">IGDB.com</a>.</p>
    {/if}
  </section>
{/if}

<style>
  p { margin: 0.625rem 0 1.25rem; }
  .trend { display: grid; gap: 0.4rem; margin: 0; padding: 0; list-style: none; }
  .trend li {
    display: grid;
    grid-template-columns: minmax(4rem, auto) minmax(0, 1fr) minmax(4rem, auto);
    align-items: center;
    gap: 0.65rem;
    font-size: var(--text-small);
  }
  .trend time { color: var(--t3); font-family: var(--font-data); }
  meter { width: 100%; }
  .trend-value { grid-column: 3; text-align: end; font-variant-numeric: tabular-nums; }
</style>
