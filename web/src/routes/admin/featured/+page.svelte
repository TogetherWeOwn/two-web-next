<script lang="ts">
import AdminShell from "#lib/AdminShell.svelte";
import {
  featuredListUrl,
  featuredListHasFilters,
  featuredListClearUrl,
} from "../../../../../src/admin/featured-list-query";
import type { PageProps } from "./$types";

let { data }: PageProps = $props();
</script>

{#snippet sortHeading(header: PageProps["data"]["positionHeader"])}
  <th scope="col" aria-sort={header.ariaSort}>
    <a href={header.href} aria-label={header.ariaLabel}>{header.text}</a>
  </th>
{/snippet}

<AdminShell restoredWrite={data.restoredWrite} title="Featured content">
<section>
  <div class="admin-head">
    <h1>Featured content</h1>
    <a class="btn" href="/admin/featured/new" data-testid="new-featured">New featured slot</a>
  </div>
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
    <div class="field filter-actions">
      <button type="submit" class="btn secondary">Filter</button>
      {#if featuredListHasFilters(data.query)}
        <a href={featuredListClearUrl(data.query)}>Clear filters</a>
      {/if}
    </div>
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
                  <button type="submit" class="link" aria-label={`Unpublish ${r.title}`}>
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
