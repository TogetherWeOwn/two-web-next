<script lang="ts">
import EmberShell from "#lib/EmberShell.svelte";
import { boardCaption, SPARKS_BOARD_PATH } from "../../../../../src/leaderboards/captions";
import { PROFILE_FIELD_IDS } from "../../../../../src/profiles/presentation";
import { canonicalUrl } from "../../../../../src/seo";
import { utcPeriodShortcuts } from "../../../../../src/hotzones/season";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
const { sparks, season, scope, activity, rows, viewerUsername, available, appUrl } = $derived(data);
const title = $derived(sparks ? "Rooms Sparked" : "Member leaderboard");
const periods = utcPeriodShortcuts();
const filtered = $derived(
  activity !== null || !["all", periods.month, periods.quarter].includes(season),
);
const destination = (
  nextScope: string,
  nextSeason = season,
  nextActivity: string | null = activity,
) => {
  const params = new URLSearchParams();
  if (nextSeason !== "all") params.set("season", nextSeason);
  if (nextScope !== "overall") params.set("scope", nextScope);
  if (nextActivity !== null) params.set("activity", nextActivity);
  const query = params.toString();
  return query === "" ? "/leaderboards/members" : `/leaderboards/members?${query}`;
};
</script>

<EmberShell
  restoredWrite={data.restoredWrite}
  {title}
  canonical={canonicalUrl(appUrl, "/leaderboards/members")}
  robots="noindex, nofollow"
  description={sparks ? "Members ranked by the voice rooms they sparked." : "Members ranked by events they answered going to."}
  theme="schedule"
  scheduleStyles={false}
  activeNav="leaderboard"
  loginReturnTo={sparks ? SPARKS_BOARD_PATH : destination(scope)}
>
  <p class="strap">Members only</p>
  <h1>{title}</h1>
  <p class="lead">
    {sparks
      ? "Members ranked by how many open voice rooms they sparked, all time."
      : "Members ranked by events they answered going to."}
    Opt out anytime on your <a href="/profile">profile</a>.
  </p>
  <div class="toolbar">
    <nav class="segments" aria-label="Member boards">
      <a href="/leaderboards/members" aria-current={sparks ? undefined : "page"}>Events</a>
      <a href={SPARKS_BOARD_PATH} aria-current={sparks ? "page" : undefined}>Rooms Sparked</a>
    </nav>
    {#if !sparks}
      <nav class="segments" aria-label="Board scope">
        <a href={destination("overall")} aria-current={scope === "overall" ? "page" : undefined}>Overall</a>
        <a href={destination("relative")} aria-current={scope === "relative" ? "page" : undefined}>Around you</a>
      </nav>
      <nav class="segments" aria-label="Board period">
        <a href={destination(scope, periods.month)} aria-current={season === periods.month ? "page" : undefined}>This month</a>
        <a href={destination(scope, periods.quarter)} aria-current={season === periods.quarter ? "page" : undefined}>This quarter</a>
        <a href={destination(scope, "all")} aria-current={season === "all" ? "page" : undefined}>All time</a>
      </nav>
    {/if}
    <a class="toolbar-end" href="/profile#{PROFILE_FIELD_IDS.leaderboard_opt_out}">Leaderboard privacy setting →</a>
  </div>
  {#if !sparks}
    <details class="filter-panel" open={filtered}>
      <summary>Pick a season or game</summary>
      <form class="field-row" method="get" action="/leaderboards/members" aria-label="Filter the leaderboard">
        {#if scope !== "overall"}<input type="hidden" name="scope" value={scope} />{/if}
        <p>
          <label for="board-season">Season (all, 2026, 2026-09 or 2026-Q3)</label>
          <input id="board-season" name="season" type="text" value={season} />
        </p>
        <p>
          <label for="board-activity">Game (blank for every game)</label>
          <input id="board-activity" name="activity" type="text" value={activity ?? ""} />
        </p>
        <button class="btn secondary" type="submit">Show board</button>
      </form>
    </details>
  {/if}
  {#if !available}
    <p class="notice" role="status">Rankings are temporarily unavailable.</p>
  {:else if rows.length === 0}
    <p class="notice" role="status">
      {#if sparks}
        Nobody is ranked for Rooms Sparked yet.
      {:else if scope === "relative"}
        You are not ranked for this season and game yet. See the <a href={destination("overall")}>overall board</a>, or answer going to get ranked at an upcoming <a href="/events">event</a>.
      {:else if activity === null}
        Nobody is ranked for this season and game yet. Browse <a href="/events">events</a> to get ranked.
      {:else}
        Nobody is ranked for this season and game yet. Browse <a href="/events">events</a> to get ranked, or <a href={destination("overall", season, null)}>show every game</a>.
      {/if}
    </p>
  {:else}
    <table>
      <caption>{sparks ? "All-time Rooms Sparked rankings" : boardCaption({ season, scope, activity })}</caption>
      <thead><tr><th scope="col">Rank</th><th scope="col">Member</th><th scope="col">{sparks ? "Rooms Sparked" : "Going"}</th></tr></thead>
      <tbody>
        {#each rows as row}
          <tr aria-current={row.isViewer ? "true" : undefined}>
            <td>{row.rank}</td><th scope="row">{row.username}{#if row.isViewer}{" "}<span class="ember-tag">You</span>{/if}</th><td>{row.count}</td>
          </tr>
        {/each}
      </tbody>
    </table>
  {/if}
</EmberShell>

<style>
  table { box-shadow: var(--ember-card-shadow); }
  .ember-tag { margin-left: 8px; color: var(--two-color-state-ok); letter-spacing: normal; text-transform: none; }
</style>
