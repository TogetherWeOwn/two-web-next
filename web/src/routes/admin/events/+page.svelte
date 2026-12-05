<script lang="ts">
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

// Markup contract of EventsPage (src/admin/pages/events-list.tsx): the
// search form, sort headers, fill badges, row actions, paging nav, empty
// states and testids are shared, so the existing admin E2E selectors still
// apply when this route owns traffic. Timestamps arrive as ISO strings from
// the load and the start cell displays the date, clock time and UTC. No island and
// no event handlers: every control is a plain GET form, sort/paging link or
// POST form to the Hono-owned mutation endpoints, so the page works with
// JavaScript disabled, exactly like the Hono panel. The pause review below
// arrives as pre-rendered server HTML via load data (the same
// src/admin/rsvp-review.ts renderer Hono mirrors), injected via {@html}:
// inlined literals or a shared component would breach the client gzip and
// file-count ceilings. The parity test fails on drift.
let { data }: PageProps = $props();
const { query, rows, hasNext, emptyText, pauseReviews } = $derived(data);
// §4a: same-title rows share one page; only those names take the ISO suffix.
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
  <h1 id="events-heading">Events</h1>
  <form method="get" action="/admin/events" class="filters">
    <input type="hidden" name="sort" value={query.sort} />
    <input type="hidden" name="order" value={query.order} />
    <div class="field search-field">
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
      <button type="submit" class="btn">Filter</button>
      {#if eventListHasFilters(query)}
        <a href={eventListClearUrl(query)}>Clear filters</a>
      {/if}
    </div>
  </form>
  <p>
    <a class="btn" href="/admin/events/new" data-testid="new-event">New event</a>
  </p>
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
                  <!-- HTML dates require an unsigned, nonzero year. Keep earlier instants readable. -->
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
              <td>
                {#if r.status === "draft"}
                  <a class="link" href={`/e/${encodeURIComponent(r.eventKey)}?review=1`} aria-label={`Review ${r.title}${sameTitleSuffix(r.title, rowIso(r), duplicates)}`} data-testid="review-event">Review</a>
                  <form method="post" action={`/admin/events/${r.eventKey}/publish`}>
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
                    {@html pauseReviews[r.eventKey] ?? ""}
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
              </td>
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

<style>
  section {
    container-type: inline-size;
    border-color: var(--color-hair2);
    padding-block: var(--space-6);
    font: var(--text-small) / var(--leading-body) var(--font-ui);
  }

  /* Scope the legacy class names and the server-rendered RSVP disclosure to this list. */
  section :global {
    h1 {
      margin-block: 0 var(--space-3);
      font: var(--font-weight-display) var(--text-h3) / var(--leading-heading) var(--font-display);
      letter-spacing: var(--tracking-h3);
    }

    .hint,
    #events-scroll-hint {
      color: var(--color-lobby-muted);
      font-size: inherit;
    }

    .filters,
    .actions {
      flex-wrap: wrap;
      gap: var(--space-3);
    }

    .filters {
      align-items: start;
    }

    .filters .field {
      min-inline-size: 0;
    }

    .search-field {
      flex: 1 1 11rem;
    }

    .search-field .hint {
      margin-block: var(--space-1) 0;
    }

    .field label {
      margin-block-end: var(--space-1);
      font-weight: var(--font-weight-semibold);
    }

    .field :is(input, select) {
      min-block-size: 44px;
      padding: var(--space-2) var(--space-3);
      color: var(--color-lobby-ink);
      background: var(--color-lobby-raised);
      border: 1px solid var(--color-lobby-line);
      border-radius: var(--radius-s);
    }

    .field select {
      padding-inline: var(--space-2);
    }

    .filter-actions {
      display: flex;
      flex-direction: column;
      align-items: start;
      gap: var(--space-1);
      padding-block-start: calc(1lh + var(--space-1));
    }

    :is(a:not(.btn), button.link, summary) {
      color: var(--color-lobby-accent);
      text-underline-offset: 0.2em;
    }

    .btn {
      padding-inline: var(--space-4);
      color: var(--color-lobby-on-accent);
      background: var(--color-lobby-accent);
      border: 1px solid transparent;
      border-radius: var(--radius-s);
      font: inherit;
      font-weight: var(--font-weight-semibold);
      letter-spacing: normal;
      text-transform: none;
    }

    .btn:hover {
      background: var(--color-accent-hi);
    }

    .admin-table-scroll {
      --title-width: clamp(7rem, 29vw, 11rem);
      scroll-padding-inline-start: var(--title-width);
      scrollbar-color: var(--color-lobby-line) var(--color-lobby-surface);
      border: 1px solid var(--color-hair2);
      border-radius: var(--radius-s);
    }

    .admin-table {
      border-collapse: separate;
      border-spacing: 0;
    }

    .admin-table :is(th, td) {
      padding: var(--space-2) var(--space-3);
      border-color: var(--color-hair2);
      vertical-align: top;
    }

    .admin-table tr:last-child td {
      border-block-end: 0;
    }

    .admin-table :is(th, .event-start, .event-fill) {
      font-family: var(--font-data);
    }

    .admin-table :is(th, time) {
      white-space: nowrap;
    }

    .admin-table th {
      background: var(--color-lobby-raised);
      font-weight: var(--font-weight-regular);
    }

    .admin-table :is(th:first-child, td:first-child:not([colspan])) {
      position: sticky;
      inset-inline-start: 0;
      z-index: 1;
    }

    .admin-table td:first-child:not([colspan]) {
      min-inline-size: clamp(7rem, 25vw, 9rem);
      max-inline-size: var(--title-width);
      overflow-wrap: anywhere;
      background: var(--color-lobby-surface);
    }

    .event-fill {
      white-space: nowrap;
    }

    .fill-note {
      display: block;
      color: var(--color-warn);
    }

    .event-status {
      display: inline-block;
      padding-inline: var(--space-2);
      background: var(--color-g3);
      border-radius: var(--radius-pill);
      color: var(--color-lobby-muted);
    }

    .event-status[data-status="published"] {
      color: var(--color-ok);
      background: var(--color-ok-bg);
    }

    .event-status[data-status="cancelled"] {
      color: var(--color-danger);
      background: var(--color-danger-bg);
    }

    .admin-table .rsvp-review {
      min-inline-size: 0;
    }

    .admin-table td:last-child:not([colspan]) {
      min-inline-size: 9rem;
    }

    .admin-table button.link {
      padding-inline: 0;
      text-align: start;
    }

    .rsvp-review[open] {
      background: var(--color-lobby-raised);
      border-color: var(--color-lobby-line);
    }

    .rsvp-review-id {
      color: var(--color-lobby-muted);
    }

    :is(input, select, button, a, summary, .admin-table-scroll):focus-visible {
      outline: var(--focus-width) solid var(--color-lobby-focus);
      outline-offset: var(--focus-offset);
    }
  }

  @container (max-width: 39rem) {
    section :global(.filters) {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }

    section :global(:is(.search-field, .filter-actions)) {
      grid-column: 1 / -1;
      padding-block-start: 0;
    }

    section :global(.filter-actions) {
      flex-flow: row wrap;
      align-items: center;
      gap: var(--space-3);
    }

    section :global(.event-start) {
      min-inline-size: 15ch;
    }

    section :global(.admin-table time) {
      white-space: normal;
    }

    section :global(.admin-table .hint) {
      font-size: var(--text-label);
    }
  }

  @media (forced-colors: active) {
    section :global(:is(input, select, button, a, summary, .admin-table-scroll):focus-visible) {
      outline-color: Highlight;
    }
  }
</style>
