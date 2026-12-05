<script lang="ts">
import AdminShell from "#lib/AdminShell.svelte";
import {
  featuredListUrl,
  featuredListHasFilters,
  featuredListClearUrl,
} from "../../../../../src/admin/featured-list-query";
import type { PageProps } from "./$types";

// Markup contract of FeaturedPage (src/admin/pages/featured-list.tsx): the
// new/edit destinations, the GET search form, the sortable position and
// last-changed headers, the row testids, the UTC window bounds, the
// scroll-hint region and the prev/next pagination are shared, so the
// existing admin E2E selectors still apply when this route owns traffic.
// Rows arrive from the load with datetimes pre-rendered as ISO strings and
// the publish/window status resolved through the shared featuredStatus(),
// exactly as the Hono page emits them. No JavaScript: the search form is a
// plain GET and every sort/page change is a link.
let { data }: PageProps = $props();
</script>

{#snippet sortHeading(header: PageProps["data"]["positionHeader"])}
  <th scope="col" aria-sort={header.ariaSort}>
    <a href={header.href} aria-label={header.ariaLabel}>{header.text}</a>
  </th>
{/snippet}

<AdminShell restoredWrite={data.restoredWrite} title="Featured content">
<section>
  <h1>Featured content</h1>
  <p>
    <a class="btn featured-create" href="/admin/featured/new" data-testid="new-featured">New featured slot</a>
  </p>
  <form method="get" action="/admin/featured" class="filters">
    <input type="hidden" name="sort" value={data.query.sort} />
    <input type="hidden" name="order" value={data.query.order} />
    <div class="field">
      <label for="q">Search titles</label>
      <input id="q" name="q" type="search" value={data.query.q} />
    </div>
    <div class="field">
      <label for="published">Published</label>
      <select id="published" name="published">
        <option value="" selected={data.query.published === ""}>All</option>
        <option value="1" selected={data.query.published === "1"}>Published</option>
        <option value="0" selected={data.query.published === "0"}>Unpublished</option>
      </select>
    </div>
    <div class="field">
      <button type="submit" class="btn">Filter</button>
    </div>
    {#if featuredListHasFilters(data.query)}
      <div class="field">
        <a href={featuredListClearUrl(data.query)}>Clear filters</a>
      </div>
    {/if}
  </form>
  <p id="featured-scroll-hint">Scroll horizontally to see all columns on smaller screens.</p>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex: keyboard-scrollable
    region per the Hono contract (src/admin/pages/featured-list.tsx) — the
    wide table scrolls horizontally on small screens and the hint above names
    this region, so keyboard users need the tab stop. -->
  <div
    class="featured-table-scroll"
    role="region"
    aria-label="Featured content list"
    aria-describedby="featured-scroll-hint"
    tabindex={0}
    data-testid="featured-table-scroll"
  >
    <table class="admin-table featured-table" data-testid="featured-table">
      <thead>
        <tr>
          <th scope="col">Title</th>
          <th scope="col">Status</th>
          {@render sortHeading(data.positionHeader)}
          <th scope="col">Window (UTC)</th>
          {@render sortHeading(data.updatedHeader)}
        </tr>
      </thead>
      <tbody>
        {#each data.rows as r (r.id)}
          <tr>
            <td>
              <a href={`/admin/featured/${r.id}`}>{r.title}</a>
              {#if r.status !== "unpublished"}
                <form method="post" action={`/admin/featured/${r.id}/unpublish`}>
                  <button type="submit" class="btn" aria-label={`Unpublish ${r.title}`}>
                    Unpublish
                  </button>
                </form>
              {/if}
            </td>
            <td data-testid={`featured-status-${r.id}`}>
              <span class="featured-status featured-status-{r.status}" data-status={r.status}>
                {r.status}
              </span>
            </td>
            <td class="featured-position" data-testid={`featured-position-${r.id}`}>{r.position}</td>
            <td>
              <span class="featured-window-bound">
                {#if r.startsAt}<time datetime={r.startsAt}>{r.startsAt}</time>{:else}—{/if}
              </span>
              <span class="featured-window-bound">
                → {#if r.endsAt}<time datetime={r.endsAt}>{r.endsAt}</time>{:else}—{/if}
              </span>
            </td>
            <td><time datetime={r.updatedAt}>{r.updatedAt}</time></td>
          </tr>
        {:else}
          <tr>
            <td colspan={5} data-testid="featured-empty">{data.emptyText}</td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
  {#if data.rows.length === 0 && data.query.page > 1}
    <p>
      <a href={featuredListUrl(data.query, { page: 1 })}>First page of these results</a>
    </p>
  {/if}
  <nav aria-label="Featured content pages" class="actions">
    {#if data.previousHref}
      <a rel="prev" href={data.previousHref}>Previous</a>
    {/if}
    <span>Page {data.query.page}</span>
    {#if data.nextHref}
      <a rel="next" href={data.nextHref}>Next</a>
    {/if}
  </nav>
</section>
</AdminShell>

<style>
  section {
    --featured-title-width: clamp(7rem, 28vw, 9rem);
    border-color: var(--color-hair2);
    padding-block: var(--space-6);
    font: var(--text-small) / var(--leading-body) var(--font-ui);
  }

  section :global {
    h1 {
      margin-block: 0 var(--space-3);
      font: var(--font-weight-display) var(--text-h3) / var(--leading-heading) var(--font-display);
      letter-spacing: var(--tracking-h3);
    }

    a {
      color: var(--color-lobby-accent);
      text-underline-offset: 0.2em;
    }

    a:not(.btn):hover {
      color: var(--color-accent-hi);
    }

    .filters, .actions {
      flex-wrap: wrap;
      gap: var(--space-3);
    }

    .filters .field {
      min-inline-size: 0;
    }

    .field label {
      margin-block-end: var(--space-1);
      font-weight: var(--font-weight-semibold);
    }

    .field :is(input, select), .btn {
      min-block-size: 44px;
      padding: var(--space-2) var(--space-3);
      color: var(--color-lobby-ink);
      background: var(--color-lobby-raised);
      border: 1px solid var(--color-lobby-line);
      border-radius: var(--radius-s);
      font: inherit;
    }

    .btn {
      font-weight: var(--font-weight-semibold);
      letter-spacing: normal;
      text-transform: none;
      cursor: pointer;
    }

    .btn:hover {
      background: var(--color-g3);
    }

    .featured-create {
      padding-inline: var(--space-4);
      color: var(--color-lobby-on-accent);
      background: var(--color-lobby-accent);
      border-color: transparent;
    }

    .featured-create:hover {
      background: var(--color-accent-hi);
    }

    #featured-scroll-hint, td[colspan], .actions {
      color: var(--color-lobby-muted);
    }

    .featured-table-scroll {
      scroll-padding-inline-start: calc(var(--featured-title-width) + var(--space-4));
      scrollbar-color: var(--color-lobby-line) var(--color-lobby-surface);
    }

    .featured-table {
      min-width: 0;
      border-collapse: separate;
      border-spacing: 0;
    }

    .featured-table :is(th, td) {
      padding: var(--space-2) var(--space-3);
      border-color: var(--color-hair2);
      vertical-align: top;
    }

    .featured-table tr {
      height: 40px;
    }

    .featured-table th {
      background: var(--color-lobby-raised);
      font-weight: var(--font-weight-regular);
    }

    .featured-table :is(th, time, .featured-position, .featured-window-bound) {
      font-family: var(--font-data);
      font-variant-numeric: tabular-nums;
    }

    .featured-table :is(th, time, .featured-window-bound) {
      font-size: var(--text-label);
    }

    .featured-table :is(th:first-child, td:first-child:not([colspan])) {
      position: sticky;
      inset-inline-start: 0;
      z-index: 1;
      min-width: var(--featured-title-width);
      max-inline-size: var(--featured-title-width);
    }

    .featured-table td:first-child:not([colspan]) {
      overflow-wrap: anywhere;
      background: var(--color-lobby-surface);
    }

    .featured-table .btn {
      min-block-size: 28px;
      margin-block-start: var(--space-1);
      padding: var(--space-1) var(--space-2);
      color: var(--color-danger);
      background: transparent;
      border-color: transparent;
      font-size: var(--text-label);
    }

    .featured-table .btn:hover {
      background: var(--color-danger-bg);
    }

    .featured-status {
      padding: 0 var(--space-2);
      color: var(--color-lobby-muted);
      background: var(--color-g3);
      border-radius: var(--radius-pill);
      font-size: var(--text-label);
      font-weight: var(--font-weight-semibold);
    }

    .featured-status-live {
      color: var(--color-live);
      background: var(--color-live-bg);
    }

    .featured-status-scheduled {
      background: var(--color-echo-bg);
    }

    :is(input, select, button, a, .featured-table-scroll):focus-visible {
      outline: var(--focus-width) solid var(--color-lobby-focus);
      outline-offset: var(--focus-offset);
    }
  }

  @media (forced-colors: active) {
    section :global(:is(input, select, button, a, .featured-table-scroll):focus-visible) {
      outline-color: Highlight;
    }
  }
</style>
