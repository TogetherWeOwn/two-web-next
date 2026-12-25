<script lang="ts">
import { formatAdminTime } from "../../../src/admin/chronology";
import type { KitEventEditRosterView } from "../../../src/admin/kit-event-edit";

let { roster }: { roster: KitEventEditRosterView } = $props();
</script>

<section id="rsvp-roster" aria-label="RSVP roster" data-testid="rsvp-roster">
  <h2>RSVPs ({roster.total})</h2>
  <p class="hint">Save event changes before searching or sorting the roster.</p>
  <p class="hint">{roster.waitlistHint}</p>
  <p class="hint">Answered shows the latest response update in UTC, not the original waitlist join time.</p>
  <p data-testid="roster-range">{roster.rangeText}</p>
  <form method="get" action={roster.searchAction} class="filters">
    <input type="hidden" name="roster_sort" value={roster.query.sort} />
    <input type="hidden" name="roster_order" value={roster.query.order} />
    <div class="field">
      <label for="roster-status">Answer status</label>
      <select id="roster-status" name="roster_status">
        {#each roster.statusOptions as option (option.value)}
          <option value={option.value} selected={option.selected}>{option.label}</option>
        {/each}
      </select>
    </div>
    <div class="field">
      <label for="roster-q">Search members</label>
      <input id="roster-q" name="roster_q" type="search" value={roster.query.q} />
    </div>
    <div class="field">
      <button type="submit" class="btn secondary">Search</button>
    </div>
  </form>
  <p id="roster-scroll-hint">Scroll horizontally to see all columns on smaller screens.</p>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    class="admin-table-scroll"
    role="region"
    aria-label="RSVP roster list"
    aria-describedby="roster-scroll-hint"
    tabindex={0}
    data-testid="roster-table-scroll"
  >
    <table class="admin-table" data-testid="roster-table">
      <thead>
        <tr>
          <th scope="col">Member</th>
          {#each roster.sortHeaders as header (header.key)}
            <th scope="col" aria-sort={header.ariaSort}>
              <a href={header.url} aria-label={header.linkLabel}>{header.label}{header.marker}</a>
            </th>
          {/each}
        </tr>
      </thead>
      <tbody>
        {#if roster.entries.length === 0}
          <tr>
            <td colspan={4} data-testid="roster-empty">{roster.emptyText}</td>
          </tr>
        {:else}
          {#each roster.entries as entry}
            {@const time = formatAdminTime(entry.answeredAt)}
            <tr>
              <td>{entry.member}</td>
              <td>{entry.status}</td>
              <td class="admin-chronology">
                {#if time.iso}<time datetime={time.iso}>{time.label}</time>{:else}{time.label}{/if}
              </td>
              <td>
                {#if entry.waitlistPosition === null}
                  <span aria-hidden="true">—</span><span class="sr-only">Not waitlisted</span>
                {:else}
                  #{entry.waitlistPosition}
                {/if}
              </td>
            </tr>
          {/each}
        {/if}
      </tbody>
    </table>
  </div>
  {#if roster.clearUrl || roster.firstUrl}
    <p class="actions">
      {#if roster.firstUrl}<a href={roster.firstUrl}>First page of these responses</a>{/if}
      {#if roster.clearUrl}<a href={roster.clearUrl}>Clear roster filters</a>{/if}
    </p>
  {/if}
  <nav aria-label="RSVP roster pages" class="actions">
    {#if roster.prevUrl}<a rel="prev" href={roster.prevUrl}>Previous</a>{/if}
    <span>Page {roster.query.page}</span>
    {#if roster.nextUrl}<a rel="next" href={roster.nextUrl}>Next</a>{/if}
  </nav>
</section>
