<script lang="ts">
import AdminRsvpPauseReview from "#lib/AdminRsvpPauseReview.svelte";
import AdminShell from "#lib/AdminShell.svelte";
import type { PageProps } from "./$types";
import {
  eventListUrl,
  eventListHasFilters,
  eventListClearUrl,
  pageTitleDuplicates,
  sameTitleSuffix,
  type EventSort,
} from "../../../../../src/admin/event-list";
import { sortHeaderAriaLabel } from "../../../../../src/admin/table-list";
import { goingCountText } from "../../../../../src/islands/contracts-going-count";
import type { KitEventListRow } from "../../../../../src/admin/kit-events";

let { data }: PageProps = $props();
const { query, rows, hasNext, emptyText } = $derived(data);
const duplicates = $derived(pageTitleDuplicates(rows));
const rowIso = (r: (typeof rows)[number]): string | null => r.startsAt || null;
const now = new Date();
</script>

{#snippet sortHeader(label: string, sort: EventSort)}
  {@const active = query.sort === sort}
  {@const order = active && query.order === "asc" ? "desc" : "asc"}
  <th scope="col" aria-label={label} aria-sort={active ? (query.order === "asc" ? "ascending" : "descending") : undefined}>
    <a
      href={eventListUrl(query, { sort, order, page: 1 })}
      aria-label={sortHeaderAriaLabel(label, order)}
    >
      {label}{#if active}<span aria-hidden="true">{query.order === "asc" ? " ↑" : " ↓"}</span>{/if}
    </a>
  </th>
{/snippet}

{#snippet fillCell(row: KitEventListRow)}
  <td class="event-fill" data-testid={`event-fill-${row.eventKey}`}>
    {goingCountText(row.goingCount, row.capacity)}
    {#if row.capacity !== null && row.goingCount >= row.capacity}
      <span class="fill-note" data-testid={`event-fill-badge-${row.eventKey}`}> Full</span>
    {/if}
    {#if row.capacity !== null && row.goingCount > row.capacity}
      <span class="fill-note" data-testid={`event-over-capacity-${row.eventKey}`}> Over capacity</span>
    {/if}
  </td>
{/snippet}

<AdminShell restoredWrite={data.restoredWrite} title="Events">
<section aria-labelledby="events-heading">
  <div class="admin-head">
    <h1 id="events-heading">Events</h1>
    <a class="btn" href="/admin/events/new" data-testid="new-event">New event</a>
  </div>
  <form method="get" action="/admin/events" class="filters">
    <input type="hidden" name="sort" value={query.sort} />
    <input type="hidden" name="order" value={query.order} />
    <div class="field">
      <label for="q">Search titles and games</label>
      <input id="q" name="q" type="search" value={query.q} aria-describedby="q-help" />
      <p class="hint" id="q-help">Matches event titles and saved games.</p>
    </div>
    <div class="field">
      <label for="status">Status</label>
      <select id="status" name="status">
        {#each ["", "draft", "published", "cancelled", "past"] as s (s)}
          <option value={s} selected={s === query.status}>{s === "" ? "All" : s}</option>
        {/each}
      </select>
    </div>
    <div class="field">
      <label for="rsvp_open">RSVPs</label>
      <select id="rsvp_open" name="rsvp_open">
        <option value="" selected={query.rsvp_open === ""}>All</option>
        <option value="1" selected={query.rsvp_open === "1"}>Open</option>
        <option value="0" selected={query.rsvp_open === "0"}>Paused</option>
      </select>
    </div>
    <div class="field">
      <label for="series">Series</label>
      <select id="series" name="series">
        {#each [["", "All"], ["parent", "Parent"], ["child", "Child"], ["standalone", "Standalone"]] as [value, label] (value)}
          <option value={value} selected={value === query.series}>{label}</option>
        {/each}
      </select>
    </div>
    <div class="field">
      <label for="fill">Fill</label>
      <select id="fill" name="fill">
        {#each [["", "All"], ["full", "Full"], ["has_seats", "Has seats"], ["unlimited", "Unlimited"]] as [value, label] (value)}
          <option value={value} selected={value === query.fill}>{label}</option>
        {/each}
      </select>
    </div>
    <div class="field filter-actions">
      <button type="submit" class="btn secondary">Filter</button>
      {#if eventListHasFilters(query)}
        <a href={eventListClearUrl(query)}>Clear filters</a>
      {/if}
    </div>
  </form>
  <p id="events-scroll-hint">Scroll horizontally to see all columns on smaller screens.</p>
  <!-- Keyboard-scroll parity with the Hono panel (test/admin-table-scroll-parity.test.ts):
    the labelled scroll region stays Tab-focusable so keyboard users can arrow-scroll
    wide tables, per axe scrollable-region-focusable. The compiler cannot tell a
    labelled scroll region from a static div, hence the scoped ignore. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    class="admin-table-scroll"
    role="region"
    aria-label="Events list"
    aria-describedby="events-scroll-hint"
    tabindex={0}
    data-testid="events-table-scroll"
  >
    <table class="admin-table" data-testid="events-table">
      <thead>
        <tr>
          {@render sortHeader("Title", "title")}
          {@render sortHeader("Status", "status")}
          {@render sortHeader("Starts (UTC)", "starts_at")}
          <th scope="col">Fill</th>
          <th scope="col">Actions</th>
        </tr>
      </thead>
      <tbody>
        {#if rows.length === 0}
          <tr>
            <td colspan={5} data-testid="events-empty">{emptyText}</td>
          </tr>
        {:else}
          {#each rows as r (r.eventKey)}
            <tr>
              <td>
                <a href={`/admin/events/${r.eventKey}`}>{r.title}</a>
                {#if r.game?.trim()}
                  <span class="hint"><br />{r.game}</span>
                {/if}
              </td>
              <td data-testid={`event-status-${r.eventKey}`}>
                <span class="event-status" data-status={r.status}>{r.status}</span>
              </td>
              <td class="event-start">
                {#if r.startsAt}
                  {@const label = r.startsAt.replace("T", " ").replace("Z", " UTC")}
                  {#if r.startsAt.startsWith("-") || r.startsAt.startsWith("0000-")}
                    {label}
                  {:else}
                    <time datetime={r.startsAt.replace(/^\+/, "")}>{label}</time>
                  {/if}
                {:else}
                  <span data-testid={`event-unrenderable-time-${r.eventKey}`}>Unrenderable time</span>
                {/if}
                {#if r.startsAt && !r.endsAt}
                  <span data-testid={`event-unrenderable-time-${r.eventKey}`}> (unrenderable end time)</span>
                {/if}
              </td>
              {@render fillCell(r)}
              <td><div class="row-actions">
                {#if r.status === "draft"}
                  <a class="link" href={`/e/${encodeURIComponent(r.eventKey)}?review=1`} aria-label={`Review ${r.title}${sameTitleSuffix(r.title, rowIso(r), duplicates)}`} data-testid="review-event">Review</a>
                  <form method="post" action={`/admin/events/${r.eventKey}/publish`}>
                    <input type="hidden" name="saved_updated_at" value={r.updatedAt} />
                    <button
                      type="submit"
                      class="link"
                      aria-label={`Publish ${r.title}${sameTitleSuffix(r.title, rowIso(r), duplicates)}`}
                      >Publish</button
                    >
                  </form>
                {/if}
                {#if r.status === "draft" || r.status === "published"}
                  <form method="post" action={`/admin/events/${r.eventKey}/cancel`}>
                    <button
                      type="submit"
                      class="link"
                      aria-label={`Cancel ${r.title}${sameTitleSuffix(r.title, rowIso(r), duplicates)}`}
                      >Cancel</button
                    >
                  </form>
                {/if}
                {#if r.status === "published" && new Date(r.endsAt) > now}
                  {#if r.rsvpOpen}
                    <AdminRsvpPauseReview
                      title={r.title}
                      eventKey={r.eventKey}
                      titleSuffix={sameTitleSuffix(r.title, rowIso(r), duplicates)}
                    />
                  {:else}
                    <form method="post" action={`/admin/events/${r.eventKey}/rsvp-reopen`}>
                      <button
                        type="submit"
                        class="link"
                        data-testid="rsvp-reopen"
                        aria-label={`Reopen RSVPs for ${r.title}${sameTitleSuffix(r.title, rowIso(r), duplicates)}`}
                      >
                        Reopen RSVPs
                      </button>
                    </form>
                  {/if}
                {/if}
              </div></td>
            </tr>
          {/each}
        {/if}
      </tbody>
    </table>
  </div>
  {#if rows.length === 0 && query.page > 1}
    <p>
      <a href={eventListUrl(query, { page: 1 })}>First page of these results</a>
    </p>
  {/if}
  <nav aria-label="Event pages" class="actions">
    {#if query.page > 1}
      <a rel="prev" href={eventListUrl(query, { page: query.page - 1 })}>Previous</a>
    {/if}
    <span>Page {query.page}</span>
    {#if hasNext}
      <a rel="next" href={eventListUrl(query, { page: query.page + 1 })}>Next</a>
    {/if}
  </nav>
</section>
</AdminShell>
