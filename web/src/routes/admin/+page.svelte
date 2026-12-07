<script lang="ts">
import AdminShell from "#lib/AdminShell.svelte";
import type { PageProps } from "./$types";

// Markup contract of AdminDashboard (src/admin/pages/dashboard.tsx): the
// actor testid, the resource destinations, and the funnel/zero-search
// sections and testids are shared, so the existing admin E2E selectors
// still apply when this route owns traffic. Dates arrive pre-rendered as
// ISO strings from the load, exactly as the Hono page emits them.
let { data }: PageProps = $props();
const { actor, funnel, zeroSearches, retentionDays } = $derived(data);
const outcomes = $derived(funnel ? Object.entries(funnel) : []);
</script>

<AdminShell restoredWrite={data.restoredWrite} title="Dashboard">
<section class="dashboard" aria-labelledby="admin-heading">
  <h1 id="admin-heading">Moderation</h1>
  <p class="lead">
    Signed in as <strong data-testid="admin-actor">{actor.username}</strong>.
  </p>
  <ul class="facts">
    <li class="card">
      <h2><a href="/admin/events">Events</a></h2>
      <p>Drafts, publishing, cancellations. Create-as-draft; events are never deleted.</p>
    </li>
    <li class="card">
      <h2><a href="/admin/featured">Featured content</a></h2>
      <p>Landing-page slots: publish toggle, ordering, show window.</p>
    </li>
    <li class="card">
      <h2><a href="/admin/activity-log">Activity log</a></h2>
      <p>Who changed what, when. Read-only; views that name a member are access-logged.</p>
    </li>
    <li class="card">
      <h2><a href="/admin/join-attempts">Join attempts</a></h2>
      <p>Every join try, outcome and refusal. Read-only.</p>
    </li>
    {#if data.reconciliationAvailable}
      <li class="card">
        <h2><a href="/admin/reconciliation">Reconciliation</a></h2>
        <p>Review recorded reconciliation intents. Some unconfirmed changes may not appear here.</p>
      </li>
    {/if}
  </ul>
  {#if funnel}
    <section class="dashboard-widget" data-testid="join-funnel" aria-labelledby="join-funnel-heading">
      <h2 id="join-funnel-heading">Join funnel, last {retentionDays} days</h2>
      {#if outcomes.length === 0}
        <p class="empty-state" data-testid="join-funnel-empty">No join attempts in the window.</p>
      {:else}
        <p class="scroll-hint" id="join-funnel-scroll-hint">Scroll horizontally to see all columns on smaller screens.</p>
        <!-- svelte-ignore a11y_no_noninteractive_tabindex: Hono parity — the scroll region is intentionally keyboard-focusable so keyboard users can scroll the wide table on narrow screens (axe scrollable-region-focusable requires it); region pattern matches src/admin/pages/dashboard.tsx. -->
        <div
          class="admin-table-scroll"
          role="region"
          aria-label="Join funnel"
          aria-describedby="join-funnel-scroll-hint"
          tabindex="0"
          data-testid="join-funnel-table-scroll"
        >
          <table class="admin-table">
            <thead>
              <tr><th scope="col">Outcome</th><th scope="col" class="count">Attempts</th></tr>
            </thead>
            <tbody>
              {#each outcomes as [outcome, n] (outcome)}
                <tr>
                  <td>{outcome}</td>
                  <td class="count" data-testid={`funnel-${outcome}`}>{n}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </section>
  {/if}
  {#if zeroSearches}
    <section class="dashboard-widget" data-testid="top-zero-searches" aria-labelledby="zero-searches-heading">
      <h2 id="zero-searches-heading">Top searches with no results</h2>
      <p>
        What guests looked for on /events and found nothing. A repeat miss is a game night
        nobody posted yet.
      </p>
      {#if zeroSearches.length === 0}
        <p class="empty-state" data-testid="top-zero-searches-empty">No missed searches.</p>
      {:else}
        <p class="scroll-hint" id="top-zero-searches-scroll-hint">Scroll horizontally to see all columns on smaller screens.</p>
        <!-- svelte-ignore a11y_no_noninteractive_tabindex: Hono parity — the scroll region is intentionally keyboard-focusable so keyboard users can scroll the wide table on narrow screens (axe scrollable-region-focusable requires it); region pattern matches src/admin/pages/dashboard.tsx. -->
        <div
          class="admin-table-scroll"
          role="region"
          aria-label="Top searches with no results"
          aria-describedby="top-zero-searches-scroll-hint"
          tabindex="0"
          data-testid="top-zero-searches-table-scroll"
        >
          <table class="admin-table zero-search-table">
            <thead>
              <tr><th scope="col">Search</th><th scope="col" class="count">Misses</th><th scope="col">Last searched</th></tr>
            </thead>
            <tbody>
              {#each zeroSearches as r (r.query)}
                <tr>
                  <td>{r.query}</td>
                  <td class="count">{r.searches}</td>
                  <td><time datetime={r.lastSearchedAt}>{r.lastSearchedAt}</time></td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </section>
  {/if}
</section>
</AdminShell>

<style>
  .dashboard,
  .dashboard-widget {
    border-color: var(--color-hair2);
    padding-block: var(--space-6);
  }

  .dashboard {
    color: var(--color-lobby-ink);
    font: var(--text-small) / var(--leading-body) var(--font-ui);
  }

  h1,
  .dashboard-widget h2 {
    margin-block: 0 var(--space-3);
    font: var(--font-weight-display) var(--text-h3) / var(--leading-heading) var(--font-display);
    letter-spacing: var(--tracking-h3);
  }

  .lead,
  .card p,
  .dashboard-widget p {
    color: var(--color-lobby-muted);
  }

  .lead {
    font-size: inherit;
  }

  .lead strong {
    color: var(--color-lobby-ink);
    overflow-wrap: anywhere;
  }

  .facts {
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr));
    gap: var(--space-3);
    margin-block: var(--space-5) var(--space-6);
  }

  .card,
  .admin-table-scroll,
  .empty-state {
    border: 1px solid var(--color-lobby-line);
    border-radius: var(--radius-s);
  }

  .card,
  .empty-state {
    padding: var(--space-3) var(--space-4);
    background: var(--color-lobby-raised);
  }

  .dashboard .card h2 a:any-link {
    color: var(--color-lobby-accent);
    display: inline-flex;
    align-items: center;
    min-block-size: 24px;
    text-underline-offset: 0.15em;
  }

  .dashboard .card h2 a:hover {
    color: var(--color-accent-hi);
  }

  .dashboard-widget p {
    margin-block: 0 var(--space-3);
  }

  .dashboard-widget .empty-state {
    margin-block: 0;
  }

  .admin-table-scroll {
    scrollbar-color: var(--color-lobby-muted) var(--color-lobby-surface);
  }

  .admin-table :is(th, td) {
    padding: var(--space-2) var(--space-3);
    border-color: var(--color-hair2);
  }

  .admin-table tr:last-child td {
    border-bottom: 0;
  }

  .admin-table th {
    background: var(--color-lobby-raised);
    font-weight: var(--font-weight-semibold);
    white-space: nowrap;
  }

  .admin-table .count {
    text-align: end;
    font-variant-numeric: tabular-nums;
  }

  .admin-table :is(th, time, td.count) {
    font-family: var(--font-data);
  }

  .zero-search-table td:first-child {
    min-inline-size: 14ch;
    overflow-wrap: anywhere;
  }

  time {
    white-space: nowrap;
  }

  .scroll-hint {
    font-size: var(--text-label);
  }

  :is(.card a, .admin-table-scroll):focus-visible {
    outline: var(--focus-width) solid var(--color-lobby-focus);
    outline-offset: var(--focus-offset);
  }
</style>
