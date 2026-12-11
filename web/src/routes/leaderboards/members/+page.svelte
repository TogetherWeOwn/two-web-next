<script lang="ts">
import Shell from "#lib/Shell.svelte";
import { boardCaption, SPARKS_BOARD_PATH } from "../../../../../src/leaderboards/captions";
import { canonicalUrl } from "../../../../../src/seo";
import { utcPeriodShortcuts } from "../../../../../src/hotzones/season";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
const { sparks, season, scope, activity, rows, viewerUsername, available, appUrl } = $derived(data);
const title = $derived(sparks ? "Rooms Sparked" : "Member leaderboard");
const periods = utcPeriodShortcuts();
const label = $derived(activity === null ? "every game" : activity);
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

{#snippet memberChrome()}
  <form method="post" action="/logout">
    <span class="account-caption">Signed in</span>
    <span class="who">{viewerUsername}</span>
    <button type="submit" class="link">Sign out</button>
  </form>
{/snippet}

{#snippet eventControls()}
  <p>Members ranked by events they answered going to, for season {season} and {label}. Members can opt out of leaderboards; see the <a href="/privacy">privacy policy</a>.</p>
  <nav aria-label="Board scope">
    <ul>
      <li><a href={destination("overall")} aria-current={scope === "overall" ? "page" : undefined}>Overall</a></li>
      <li><a href={destination("relative")} aria-current={scope === "relative" ? "page" : undefined}>Around you</a></li>
    </ul>
  </nav>
  <nav class="schedule-views board-periods" aria-label="Board period">
    <a href={destination(scope, periods.month)} aria-current={season === periods.month ? "page" : undefined}>This month</a>
    <a href={destination(scope, periods.quarter)} aria-current={season === periods.quarter ? "page" : undefined}>This quarter</a>
    <a href={destination(scope, "all")} aria-current={season === "all" ? "page" : undefined}>All time</a>
  </nav>
  <form method="get" action="/leaderboards/members" aria-label="Filter the leaderboard">
    {#if scope !== "overall"}<input type="hidden" name="scope" value={scope} />{/if}
    <p>
      <label for="board-season">Season (all, 2026, 2026-09 or 2026-Q3)</label>
      <input id="board-season" name="season" type="text" value={season} />
    </p>
    <p>
      <label for="board-activity">Game (blank for every game)</label>
      <input id="board-activity" name="activity" type="text" value={activity ?? ""} />
    </p>
    <p><button class="btn" type="submit">Show board</button></p>
  </form>
{/snippet}

<Shell
  restoredWrite={data.restoredWrite}
  {title}
  canonical={canonicalUrl(appUrl, "/leaderboards/members")}
  robots="noindex, nofollow"
  description={sparks ? "Members ranked by the voice rooms they sparked." : "Members ranked by events attended."}
  theme="schedule"
  activeNav="leaderboard"
  mainClass="events-page"
  loginReturnTo={sparks ? SPARKS_BOARD_PATH : destination(scope)}
  authenticated={true}
  accountChrome={memberChrome}
>
  <p class="strap">Members only</p>
  <h1>{title}</h1>
  <nav class="schedule-views" aria-label="Member boards">
    <a href="/leaderboards/members" aria-current={sparks ? undefined : "page"}>Events</a>
    <a href={SPARKS_BOARD_PATH} aria-current={sparks ? "page" : undefined}>Rooms Sparked</a>
  </nav>
  {#if sparks}
    <p>Members ranked by how many open voice rooms they sparked, all time. Members can opt out of leaderboards; see the <a href="/privacy">privacy policy</a>.</p>
  {:else}
    {@render eventControls()}
  {/if}
  <div class="board-results">
    {#if !available}
      <p class="board-status unavailable" role="status">Rankings are temporarily unavailable.</p>
    {:else if rows.length === 0}
      <p class="board-status" role="status">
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
      <table class="member-board-table">
        <caption>{sparks ? "All-time Rooms Sparked rankings" : boardCaption({ season, scope, activity })}</caption>
        <thead><tr><th scope="col">Rank</th><th scope="col">Member</th><th scope="col">{sparks ? "Rooms Sparked" : "Going"}</th></tr></thead>
        <tbody>
          {#each rows as row}
            <tr aria-current={row.isViewer ? "true" : undefined}>
              <td>{row.rank}</td><th scope="row">{row.username}{row.isViewer ? " (you)" : ""}</th><td>{row.count}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    {/if}
  </div>
</Shell>

<style>
  .board-results :global(.member-board-table) {
    /* A collapsed border can stay with the scrolling rows and expose a seam. */
    border-collapse: separate;
    border-spacing: 0;
  }

  .board-results :global(.member-board-table tbody :is(th, td)) {
    border-block-start: 0;
  }

  .board-results :global(.member-board-table :is(th, td):not(:last-child)) {
    border-inline-end: 0;
  }

  .board-results :global(.member-board-table thead th) {
    color: var(--color-lobby-ink);
    background-color: var(--color-g3);
    border-block-color: var(--color-border);
    box-shadow: none;
  }

  .board-results :global(.member-board-table tbody tr[aria-current="true"]) {
    color: var(--color-lobby-ink);
    background-color: var(--color-g4);
    outline-color: var(--color-lobby-accent);
  }

  .board-results :global(.member-board-table tbody tr[aria-current="true"] > th) {
    color: inherit;
  }

  .board-status {
    padding: var(--space-3) var(--space-4);
    color: var(--color-lobby-ink);
    background-color: var(--color-lobby-raised);
    border: 1px solid var(--color-border);
    border-inline-start-width: 3px;
    border-radius: var(--radius-s);
  }

  .board-status.unavailable {
    color: var(--color-warn);
    background-color: var(--color-warn-bg);
    border-inline-start-color: var(--color-warn);
  }

  .board-results .board-status a {
    display: inline;
    color: var(--color-lobby-accent);
    text-decoration: underline;
  }

  .board-results .board-status a:hover {
    color: var(--color-lobby-ink);
  }

  @media (forced-colors: active) {
    .board-results :global(.member-board-table tbody tr[aria-current="true"]) {
      outline-color: Highlight;
    }
  }
</style>
